import argparse
import subprocess
import os
import shutil
import sys
import math
from datetime import datetime

def parse_args():
    parser = argparse.ArgumentParser(description="LLM + BookSim2 Co-Simulation Runner")
    # Opciones de Modelo
    parser.add_argument("--model", type=str, default="mixtral", help="Target LLM Model")
    
    # Opciones de Red Espacial (BookSim2)
    parser.add_argument("--topology", type=str, default="torus", choices=["mesh", "torus", "ring"], help="BookSim2 Topology")
    parser.add_argument("--net_dims", type=int, nargs='+', default=[8], help="Network dimensions (e.g., '4 4' for 4x4, or '8' for 1D)")
    parser.add_argument("--vcs", type=int, default=4, help="Number of Virtual Channels (VCs)")
    parser.add_argument("--routing", type=str, default="dim_order", choices=["dim_order", "min_adapt"], help="Routing algorithm")
    
    # Opciones de Carga de Trabajo (LLMSimulator Workload)
    parser.add_argument("--input_len", type=int, default=1024, help="Prompt size (Prefill tokens)")
    parser.add_argument("--output_len", type=int, default=10, help="Number of tokens to generate per iteration (Decoding steps)")
    parser.add_argument("--iter", type=int, default=5, help="Number of statistical iterations to run")
    parser.add_argument("--batch_size", type=int, default=32, help="Max batch size for continuous batching")
    parser.add_argument("--tensor_degree", "--tp", type=int, default=1, help="Grado de paralelismo de tensores no-experto (Atención TP, por defecto: 1)")
    parser.add_argument("--skewness", "--skew", type=float, default=0.0, help="Factor de desbalanceo de enrutamiento MoE (0.0=uniforme, >0=distribución Zipfiana)")
    parser.add_argument("--gpu_gen", type=str, default="B100", choices=["B100", "H100", "B200", "A100"], help="Arquitectura GPU objetivo (B100, H100, B200, A100)")
    parser.add_argument("--comm_protocol", type=str, default="two_sided_nccl", choices=["two_sided_nccl", "one_sided_deepep"], help="Protocolo de comunicación MoE (two_sided_nccl o one_sided_deepep)")
    
    # Opciones de Simulación
    parser.add_argument("--parallel", action="store_true", help="Enable parallel_execution (xPU + PIM overlapping)")
    parser.add_argument("--data_mode", type=str, default="synthesis", help="Data mode (e.g., synthesis, analytical)")
    parser.add_argument("--gantt", action="store_true", help="Export Gantt charts")

    # Opciones de Debugging
    parser.add_argument("--debug_pids", action="store_true", default=True, help="Genera el CSV de ciclo de vida de los paquetes (Gantt) [Activo por defecto]")
    parser.add_argument("--no_debug_pids", action="store_true", help="Desactiva la generación del CSV de seguimiento de paquetes")
    
    return parser.parse_args()

def generate_configs(args, output_dir, total_devices):
    n_dims = len(args.net_dims)
    
    booksim_cfg_path = os.path.join(output_dir, "test.cfg")
    
    # Soporte nativo para mallas 2D asimétricas mediante AnyNet
    if args.topology == "mesh" and n_dims == 2 and args.net_dims[0] != args.net_dims[1]:
        d0, d1 = args.net_dims[0], args.net_dims[1]
        anynet_file_path = os.path.abspath(os.path.join(output_dir, f"mesh_{d0}x{d1}.txt"))
        with open(anynet_file_path, "w") as af:
            for r in range(d0):
                for c in range(d1):
                    node_id = r * d1 + c
                    neighbors = []
                    if r > 0:
                        neighbors.append(f"router {(r - 1) * d1 + c}")
                    if r < d0 - 1:
                        neighbors.append(f"router {(r + 1) * d1 + c}")
                    if c > 0:
                        neighbors.append(f"router {r * d1 + (c - 1)}")
                    if c < d1 - 1:
                        neighbors.append(f"router {r * d1 + (c + 1)}")
                    af.write(f"router {node_id} node {node_id} " + " ".join(neighbors) + "\n")
        
        # Copiar también en la raíz local para máxima compatibilidad
        shutil.copy(anynet_file_path, f"mesh_{d0}x{d1}.txt")
        
        with open(booksim_cfg_path, "w") as f:
            f.write(f"// Topologia Malla 2D Asimetrica ({d0}x{d1} = {total_devices} nodos)\n")
            f.write(f"topology = anynet;\n")
            f.write(f"network_file = {anynet_file_path};\n")
            f.write(f"routing_function = min;\n")
            f.write(f"num_vcs = {args.vcs};\n")
            f.write(f"injection_rate = 0.0;\n")
    else:
        # BookSim2 KNCube simétrico
        k_str = str(args.net_dims[0])
        with open(booksim_cfg_path, "w") as f:
            f.write(f"topology = {args.topology};\n")
            f.write(f"k = {k_str};\n")
            f.write(f"n = {n_dims};\n")
            f.write(f"routing_function = {args.routing};\n")
            f.write(f"num_vcs = {args.vcs};\n")
            f.write(f"injection_rate = 0.0;\n")

    parallel_str = "on" if args.parallel else "off"
    gantt_str = "on" if args.gantt else "off"

    nvlink_gen = 4 if args.gpu_gen in ("H100", "A100") else 5

    # Plantilla YAML inyectando las nuevas variables de carga de trabajo
    yaml_content = f"""model:
  model_name: {args.model}

system:
  gpu_gen: {args.gpu_gen}
  comm_protocol: {args.comm_protocol}
  nvlink_gen: {nvlink_gen}
  infiniband_gen: 800
  num_node: 1
  num_device: {total_devices}
  processor_type: GPU
  distribution:
    expert_tensor_degree: 1
    none_expert_tensor_degree: {args.tensor_degree}
  optimization:
    parallel_execution: {parallel_str}
    hetero_subbatch: off
    disagg_system: off
    use_low_unit_moe_only: off
    use_ramulator: off
    compressed_kv: on
    use_absorb: on
    use_flash_mla: on
    use_flash_attention: on
    reuse_kv_cache: on
    kv_cache_reuse_rate: 0.0
    prefill_mode: off
    decode_mode: on

serving:
  max_batch_size: {args.batch_size}
  max_process_token: 0

simulation:
  data: {args.data_mode}
  input_len: {args.input_len}
  output_len: {args.output_len}
  precision_byte: 1
  skewness: {args.skewness}
  iter: {args.iter}
  injection_rate: 0
  exit_out_of_memory: off
  mem_cap_limit: off

log:
  print_log: on
  export_gantt: {gantt_str}
  output_directory: {output_dir}/
  gantt_directory: {output_dir}/gantt/
"""
    
    llm_cfg_path = os.path.join(output_dir, "config.yaml")
    with open(llm_cfg_path, "w") as f:
        f.write(yaml_content)
        
    return llm_cfg_path, booksim_cfg_path

def main():
    if not os.path.exists("build/run"):
        print("❌ Error: Ejecutable 'build/run' no encontrado.")
        sys.exit(1)

    args = parse_args()
    
    # Normalización de alias de modelos (ej. deepseek, deepseek-v3 -> deepseekV3)
    if args.model.lower() in ["deepseek", "deepseekv3", "deepseek-v3", "deepseek_v3"]:
        args.model = "deepseekV3"
    elif args.model.lower() in ["mixtral", "mixtral8x7b", "mixtral_8x7b"]:
        args.model = "mixtral"

    total_devices = math.prod(args.net_dims)
    
    # ==========================================
    # GUARDARRAÍLES DE ARQUITECTURA
    # ==========================================
    if args.topology == "torus" and args.vcs < 2:
        print("🛑 ERROR CRÍTICO DE ARQUITECTURA:")
        print("   La topología Torus requiere al menos 2 VCs (num_vcs >= 2).")
        sys.exit(1)
        
    if not all(dim == args.net_dims[0] for dim in args.net_dims):
        if args.topology == "mesh" and len(args.net_dims) == 2:
            pass  # Permitido: Malla 2D asimétrica gestionada mediante AnyNet
        else:
            print("🛑 ERROR DE ARQUITECTURA (BookSim2 Limit):")
            print("   BookSim2 solo soporta mallas/toros SIMÉTRICOS usando k y n (o mallas 2D asimétricas mediante AnyNet).")
            print("   Todas las dimensiones deben ser iguales (ej. 4 4, o 4 2 con topology=mesh).")
            sys.exit(1)
        
    if total_devices % args.tensor_degree != 0:
        print("🛑 ERROR CRÍTICO DE ARQUITECTURA:")
        print(f"   El número total de dispositivos ({total_devices}) debe ser múltiplo de tensor_degree ({args.tensor_degree}).")
        sys.exit(1)

    if args.gpu_gen == "A100" and args.comm_protocol == "one_sided_deepep":
        print("⚠️ ADVERTENCIA HARDWARE (NVIDIA A100):")
        print("   Ampere SM80 (NVLink 3.0) no soporta memoria simétrica TMA/IBGDA de DeepEP.")
        print("   Forzando protocolo compatible: two_sided_nccl.")
        args.comm_protocol = "two_sided_nccl"

    if total_devices > 256:
        print("⚠️ ADVERTENCIA DE LÍMITE FÍSICO:")
        print(f"   Estás intentando simular {total_devices} GPUs. BookSim2 escalará cuadráticamente.")
        
    # EL TIP PRO: Advertencia de Tiempo de Simulación
    total_tokens_simulados = args.output_len * args.iter
    if total_tokens_simulados > 150:
        print("\n⏳ ⚠️ ADVERTENCIA DE RENDIMIENTO (Sobrecarga de Red):")
        print(f"   Estás solicitando {args.output_len} tokens x {args.iter} iteraciones = {total_tokens_simulados} pasos de decodificación.")
        print("   Como la red es ciclo a ciclo (Cycle-Accurate), esto va a inyectar una cantidad masiva de eventos.")
        print("   La simulación podría tardar varios minutos. ¡Paciencia!")
    # ==========================================

    # --- INYECTAR MODO DEBUG PARA C++ ---
    enable_debug_pids = not args.no_debug_pids
    if enable_debug_pids:
        os.environ["SIM_DEBUG_PIDS"] = "1"
    else:
        os.environ["SIM_DEBUG_PIDS"] = "0"
    # ------------------------------------

    dims_str = "x".join(map(str, args.net_dims))
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    # Naming incorporando grado de Tensor Parallelism y Skewness
    tp_suffix = f"_tp{args.tensor_degree}" if args.tensor_degree > 1 else ""
    skew_suffix = f"_skew{args.skewness}" if args.skewness > 0.0 else ""
    folder_name = f"{args.model}_{dims_str}dev_{args.topology}{tp_suffix}_bs{args.batch_size}{skew_suffix}_{timestamp}"
    output_dir = os.path.join("build", "results", folder_name)
    os.makedirs(os.path.join(output_dir, "gantt"), exist_ok=True)
    
    llm_cfg, booksim_cfg = generate_configs(args, output_dir, total_devices)
    
    shutil.copy(booksim_cfg, "test.cfg")
    shutil.copy(llm_cfg, "config.yaml")
    
    cmd_str = " ".join(sys.argv)
    executable = ["./build/run"]
    log_file_path = os.path.join(output_dir, "sim_output.txt")
    
    print(f"\n🚀 Iniciando Co-Simulación...")
    print(f"🖥️ Hardware: {args.gpu_gen} | Protocolo MoE: {args.comm_protocol}")
    print(f"🌐 Red: {dims_str} {args.topology.upper()} | VCs: {args.vcs} | Enrutamiento: {args.routing}")
    print(f"🧩 Paralelismo: Tensor Parallelism (TP) = {args.tensor_degree} | Expert TP = 1")
    skew_desc = f"{args.skewness} (Zipfian Distribution)" if args.skewness > 0.0 else "0.0 (Uniform Distribution)"
    print(f"⚖️ Desbalanceo MoE: Skewness = {skew_desc}")
    print(f"🧠 Concurrencia: Batch Size {args.batch_size} (Max. secuencias simultáneas)")
    print(f"🔄 Estadística: {args.iter} Iteraciones (Trazas pre-cargadas de 10 tokens)")
    print(f"📁 Resultados irán a: {output_dir}")
    print(f"⚙️ Comando: {cmd_str}\n" + "-"*40)
    
    track_pids_data = []  # Almacenaje en memoria de las trazas de paquetes
    
    with open(log_file_path, "w") as log_file:
        log_file.write(f"COMMAND EXECUTED: python {cmd_str}\n")
        log_file.write("-" * 50 + "\n")
        log_file.flush()
        
        process = subprocess.Popen(executable, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        
        for line in process.stdout:
            # Interceptamos la traza mágica de BookSim2
            if line.startswith("[TRACK_PID]"):
                track_pids_data.append(line.strip().replace("[TRACK_PID] ", ""))
            else:
                sys.stdout.write(line)
                log_file.write(line)
            
        process.wait()
            
    print(f"\n📦 Recolectando archivos .trc generados...")
    moved_trcs = 0
    for file in os.listdir("."):
        if file.endswith(".trc"):
            shutil.move(file, os.path.join(output_dir, file))
            moved_trcs += 1
            
    print(f"✅ Simulación terminada. Se movieron {moved_trcs} archivos .trc. Datos sellados en: {output_dir}")

    # Escribir el CSV del Tracking si está activo
    if enable_debug_pids and track_pids_data:
        csv_path = os.path.join(output_dir, "packet_tracking_debug.csv")
        with open(csv_path, "w") as f:
            f.write("PID,Source,Dest,Creation_Cycle,Inject_Cycle,Receive_Cycle,Total_Latency,Network_Latency,Queueing_Delay,Num_Flits,Size_Bytes,Avg_Flit_Latency,Throughput,Op_Type,Op_Idx,Op_Start_NS,Op_End_NS\n")
            f.write("\n".join(track_pids_data))
        print(f"🐛 Trazas PID guardadas en: {csv_path}\n")

    else:
        print("")

if __name__ == "__main__":
    main()