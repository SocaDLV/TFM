/**
 * Cycle-by-Cycle NoC Topology Playback Renderer (Tab 4.2 — "Métricas ciclo a ciclo").
 * HiDPI HTML5 Canvas supporting Light/Dark theme via window.getCanvasTheme(),
 * 1D Torus/Ring, 2D Mesh/Torus (including AnyNet 4x2), and 3D Isometric Mesh/Torus.
 *
 * Visualizes per-cycle GPU microarchitectural state (Green=Compute, Blue=Network,
 * Red=Stall, Neutral=Idle), Yellow packet balls waiting in NIC TX queues,
 * Blue packet balls traversing deterministic routing paths along physical links,
 * and priority-ordered interactive hover tooltips (Packets -> GPUs -> Links).
 */

class TopologyCycleCanvas {
  constructor(canvasId, tooltipId) {
    this.canvas = document.getElementById(canvasId);
    if (!this.canvas) return;
    this.ctx = this.canvas.getContext("2d");
    this.tooltip = document.getElementById(tooltipId);

    this.data = null;
    this.currentCycle = 0;
    this.width = 600;
    this.height = 580;

    this.nodePositions = {};
    this.linkGeomMap = {};
    this.renderedPackets = [];
    this.renderedLinks = [];

    this.hoveredTarget = null; // { kind: 'packet'|'node'|'link', ... }
    this.pinnedTarget = null;  // { kind: 'packet', pid, packetIdx } | { kind: 'gpu', gpuId }
    this.lastPointer = null;   // { mx, my, clientX, clientY }
    this.lastSnapshot = null;
    this.onCycleEvaluated = null;
    this.onSelectionChanged = null;

    this.resizeObserver = new ResizeObserver(() => this.resizeAndRender());
    if (this.canvas.parentElement) {
      this.resizeObserver.observe(this.canvas.parentElement);
    }

    this.canvas.addEventListener("mousemove", (e) => this.handleMouseMove(e));
    this.canvas.addEventListener("mouseleave", () => this.handleMouseLeave());
    this.canvas.addEventListener("click", (e) => this.handleClick(e));
  }

  setData(playbackData, keepCycle = false) {
    const prevPinned = this.pinnedTarget;
    this.data = playbackData;
    this.hoveredTarget = null;
    this.renderedPackets = [];
    this.renderedLinks = [];
    if (!keepCycle) {
      this.currentCycle = 0;
      this.pinnedTarget = null;
    } else {
      if (playbackData && this.currentCycle > playbackData.max_cycle) {
        this.currentCycle = playbackData.max_cycle;
      }
      // Preserve pinned target across windowed reloads if still valid
      if (prevPinned && prevPinned.kind === "packet" && playbackData && playbackData.packets) {
        const newIdx = this._findPacketIndexByPid(prevPinned.pid);
        this.pinnedTarget = newIdx >= 0
          ? { kind: "packet", pid: prevPinned.pid, packetIdx: newIdx }
          : { kind: "packet", pid: prevPinned.pid, packetIdx: -1, meta: prevPinned.meta || null };
      } else if (prevPinned && prevPinned.kind === "gpu" && playbackData) {
        this.pinnedTarget = prevPinned.gpuId < (playbackData.num_gpus || 0) ? prevPinned : null;
      } else {
        this.pinnedTarget = null;
      }
    }
    this.resizeAndRender();
    if (typeof this.onSelectionChanged === "function") {
      this.onSelectionChanged(this.pinnedTarget);
    }
  }

  _findPacketIndexByPid(pid) {
    if (!this.data || !this.data.packets || !this.data.packets.pids) return -1;
    const pids = this.data.packets.pids;
    for (let i = 0; i < pids.length; i++) {
      if (pids[i] === pid) return i;
    }
    return -1;
  }

  _buildPacketMetaFromIndex(idx) {
    const pkts = this.data && this.data.packets;
    if (!pkts || idx < 0 || idx >= pkts.pids.length) return null;
    const src = pkts.srcs[idx];
    const dst = pkts.dsts[idx];
    const rpaths = this.data.routing_paths || {};
    const path = rpaths[`${src}_${dst}`] || [src, dst];
    const hcArr = pkts.hop_cycles;
    return {
      pid: pkts.pids[idx],
      src,
      dst,
      c_create: pkts.c_creates[idx],
      c_inject: pkts.c_injects[idx],
      c_receive: pkts.c_receives[idx],
      flits: pkts.flits ? pkts.flits[idx] : 9,
      op_name: pkts.ops ? pkts.ops[idx] : "Scatter",
      layer: pkts.layers ? pkts.layers[idx] : "",
      hop_cycles: (hcArr && hcArr[idx]) ? hcArr[idx] : null,
      path
    };
  }

  pinPacketByPid(pid) {
    if (!this.data || !this.data.packets) return false;
    const idx = this._findPacketIndexByPid(pid);
    if (idx < 0) return false;
    const meta = this._buildPacketMetaFromIndex(idx);
    this.pinnedTarget = { kind: "packet", pid, packetIdx: idx, meta };
    this.render();
    if (typeof this.onSelectionChanged === "function") {
      this.onSelectionChanged(this.pinnedTarget);
    }
    return true;
  }

  pinGpu(gpuId) {
    if (!this.data || !this.data.nodes) return false;
    if (gpuId < 0 || gpuId >= this.data.nodes.length) return false;
    this.pinnedTarget = { kind: "gpu", gpuId };
    this.render();
    if (typeof this.onSelectionChanged === "function") {
      this.onSelectionChanged(this.pinnedTarget);
    }
    return true;
  }

  clearPin() {
    if (this.pinnedTarget === null) return;
    this.pinnedTarget = null;
    this.render();
    if (typeof this.onSelectionChanged === "function") {
      this.onSelectionChanged(null);
    }
  }

  _computePacketKinematicsAtCycle(meta, cycle) {
    const { c_create: cc, c_inject: ci, c_receive: cr, path, hop_cycles: hc, src, dst } = meta;
    const H = Math.max(1, path.length - 1);

    if (cycle < cc) {
      return {
        phase: "not_created",
        subState: "not_created",
        statusText: `Aún no creado (se creará en ciclo ${cc.toLocaleString()})`,
        isStalledAtRouter: false,
        routerId: src,
        hopIdx: 0,
        hopFrom: src,
        hopTo: path[1] !== undefined ? path[1] : dst,
        progress: 0,
        localP: 0,
        hasExactHops: !!(hc && hc.length >= 2)
      };
    }

    if (cycle < ci) {
      return {
        phase: "queued",
        subState: "nic_queue",
        statusText: `En Cola NIC de GPU ${src} (esperando ${(cycle - cc).toLocaleString()} c)`,
        isStalledAtRouter: false,
        routerId: src,
        hopIdx: 0,
        hopFrom: src,
        hopTo: path[1] !== undefined ? path[1] : dst,
        progress: 0,
        localP: 0,
        hasExactHops: !!(hc && hc.length >= 2)
      };
    }

    if (cycle >= cr) {
      return {
        phase: "delivered",
        subState: "delivered",
        statusText: `Entregado en destino GPU ${dst} (ciclo ${cr.toLocaleString()})`,
        isStalledAtRouter: false,
        routerId: dst,
        hopIdx: H - 1,
        hopFrom: path[Math.max(0, path.length - 2)],
        hopTo: dst,
        progress: 1,
        localP: 1,
        hasExactHops: !!(hc && hc.length >= 2)
      };
    }

    // Active in-flight: ci <= cycle < cr
    const dur = Math.max(1, cr - ci);
    const overallProgress = Math.max(0, Math.min(0.999999, (cycle - ci) / dur));

    if (hc && hc.length >= 2) {
      const N = Math.min(hc.length, path.length);
      if (cycle < hc[0]) {
        const hopFrom = path[0];
        const hopTo = path[1] !== undefined ? path[1] : dst;
        return {
          phase: "inflight",
          subState: "injecting",
          statusText: `Inyectando desde NIC GPU ${src} hacia Router ${hopFrom}`,
          isStalledAtRouter: false,
          routerId: hopFrom,
          hopIdx: 0,
          hopFrom,
          hopTo,
          progress: overallProgress,
          localP: 0.05,
          hasExactHops: true,
          dwellHere: 0,
          waitSoFar: cycle - ci
        };
      }

      // Locate active router h where hc[h] <= cycle < hc[h+1] (or last router N-1)
      let h = N - 1;
      for (let k = 0; k < N - 1; k++) {
        if (cycle < hc[k + 1]) {
          h = k;
          break;
        }
      }

      if (h < N - 1) {
        const hopFrom = path[h];
        const hopTo = path[h + 1];
        const lk = this._canonicalLinkKey(hopFrom, hopTo);
        const geom = this.linkGeomMap[lk];
        const linkLat = (geom && geom.isWrap) ? 2 : 1;
        const tEnter = hc[h];
        const tNext = hc[h + 1];
        const dwell = Math.max(1, tNext - tEnter);
        const wireStart = Math.max(tEnter, tNext - linkLat);
        const waitSoFar = Math.max(0, cycle - tEnter);
        const uncongestedThreshold = 4 + linkLat; // 4-stage IQRouter pipeline + wire latency

        if (cycle >= wireStart) {
          const wireFrac = linkLat > 1
            ? Math.min(0.95, Math.max(0.15, (cycle - wireStart + 0.5) / linkLat))
            : 0.55;
          return {
            phase: "inflight",
            subState: "link_transit",
            statusText: `En tránsito por enlace R${hopFrom} → R${hopTo}${linkLat === 2 ? " (Wrap 2c)" : ""}`,
            isStalledAtRouter: false,
            routerId: hopFrom,
            hopIdx: h,
            hopFrom,
            hopTo,
            progress: overallProgress,
            localP: wireFrac,
            hasExactHops: true,
            dwellHere: dwell,
            waitSoFar
          };
        }

        const isStalled = dwell > uncongestedThreshold;
        const pipeFrac = Math.min(0.16, 0.04 + 0.12 * (waitSoFar / Math.max(1, wireStart - tEnter)));
        return {
          phase: "inflight",
          subState: isStalled ? "router_stalled" : "router_pipeline",
          statusText: isStalled
            ? `Bloqueado por contención en Router ${hopFrom} (${waitSoFar}/${dwell - linkLat} c esperando enlace → R${hopTo})`
            : `Pipeline interno en Router ${hopFrom} (salto → R${hopTo})`,
          isStalledAtRouter: isStalled,
          routerId: hopFrom,
          hopIdx: h,
          hopFrom,
          hopTo,
          progress: overallProgress,
          localP: isStalled ? 0.06 : pipeFrac,
          hasExactHops: true,
          dwellHere: dwell,
          waitSoFar
        };
      }

      // Reached destination router path[N-1], draining body/tail flits into destination NIC
      const prevHopIdx = Math.max(0, N - 2);
      const hopFrom = path[prevHopIdx];
      const hopTo = path[N - 1];
      const drainTotal = Math.max(1, cr - hc[N - 1]);
      const drainElapsed = Math.max(0, cycle - hc[N - 1]);
      return {
        phase: "inflight",
        subState: "ejecting",
        statusText: `Eyectando flits en Router destino R${hopTo} (${drainElapsed}/${drainTotal} c hasta retiro tail)`,
        isStalledAtRouter: false,
        routerId: hopTo,
        hopIdx: prevHopIdx,
        hopFrom,
        hopTo,
        progress: overallProgress,
        localP: 0.94,
        hasExactHops: true,
        dwellHere: drainTotal,
        waitSoFar: drainElapsed
      };
    }

    // Legacy fallback: proportional interpolation along path
    const hopIdx = Math.min(H - 1, Math.floor(overallProgress * H));
    const localP = (overallProgress * H) - hopIdx;
    const hopFrom = path[hopIdx];
    const hopTo = path[hopIdx + 1] !== undefined ? path[hopIdx + 1] : dst;
    return {
      phase: "inflight",
      subState: "proportional",
      statusText: `En vuelo (estimado) por enlace G${hopFrom} → G${hopTo}`,
      isStalledAtRouter: false,
      routerId: hopFrom,
      hopIdx,
      hopFrom,
      hopTo,
      progress: overallProgress,
      localP,
      hasExactHops: false,
      dwellHere: 0,
      waitSoFar: 0
    };
  }

  getPinnedPacketLiveDetails(cycle = this.currentCycle) {
    if (!this.pinnedTarget || this.pinnedTarget.kind !== "packet") return null;
    let meta = null;
    if (this.pinnedTarget.packetIdx >= 0) {
      meta = this._buildPacketMetaFromIndex(this.pinnedTarget.packetIdx);
    } else if (this.pinnedTarget.meta) {
      meta = this.pinnedTarget.meta;
    }
    if (!meta) return null;

    const kin = this._computePacketKinematicsAtCycle(meta, cycle);
    const path = meta.path || [meta.src, meta.dst];
    const hc = meta.hop_cycles;
    const steps = [];

    if (hc && hc.length >= 2) {
      const N = Math.min(hc.length, path.length);
      for (let h = 0; h < N; h++) {
        const rId = path[h];
        const nextR = h < N - 1 ? path[h + 1] : null;
        const enterC = hc[h];
        const leaveC = h < N - 1 ? hc[h + 1] : meta.c_receive;
        const lk = nextR !== null ? this._canonicalLinkKey(rId, nextR) : null;
        const geom = lk ? this.linkGeomMap[lk] : null;
        const linkLat = (geom && geom.isWrap) ? 2 : 1;
        const dwell = Math.max(0, leaveC - enterC);
        const holdInRouter = nextR !== null ? Math.max(0, dwell - linkLat) : dwell;
        const wasCongested = nextR !== null && dwell > (4 + linkLat);

        let status = "pending";
        if (cycle >= leaveC) status = "done";
        else if (cycle >= enterC) {
          if (nextR !== null && cycle < Math.max(enterC, leaveC - linkLat) && wasCongested) {
            status = "stalled";
          } else {
            status = "active";
          }
        }
        steps.push({
          stepIdx: h,
          routerId: rId,
          nextRouterId: nextR,
          enterCycle: enterC,
          leaveCycle: leaveC,
          dwellCycles: dwell,
          routerHoldCycles: holdInRouter,
          linkLatency: nextR !== null ? linkLat : 0,
          isWrap: !!(geom && geom.isWrap),
          wasCongested,
          status
        });
      }
    } else {
      // Proportional estimated steps for legacy traces
      const H = Math.max(1, path.length - 1);
      const netDur = Math.max(1, meta.c_receive - meta.c_inject);
      for (let h = 0; h < path.length; h++) {
        const rId = path[h];
        const nextR = h < path.length - 1 ? path[h + 1] : null;
        const estEnter = Math.round(meta.c_inject + (netDur * h) / H);
        const estLeave = nextR !== null ? Math.round(meta.c_inject + (netDur * (h + 1)) / H) : meta.c_receive;
        let status = "pending";
        if (cycle >= estLeave) status = "done";
        else if (cycle >= estEnter && cycle >= meta.c_inject && cycle < meta.c_receive) status = "active";
        steps.push({
          stepIdx: h,
          routerId: rId,
          nextRouterId: nextR,
          enterCycle: estEnter,
          leaveCycle: estLeave,
          dwellCycles: Math.max(0, estLeave - estEnter),
          routerHoldCycles: Math.max(0, estLeave - estEnter),
          linkLatency: 0,
          isWrap: false,
          wasCongested: false,
          status,
          estimated: true
        });
      }
    }

    return {
      meta,
      kinematics: kin,
      steps,
      cycle
    };
  }

  getPinnedGpuLiveDetails(cycle = this.currentCycle) {
    if (!this.pinnedTarget || this.pinnedTarget.kind !== "gpu" || !this.data || !this.lastSnapshot) return null;
    const g = this.pinnedTarget.gpuId;
    const node = (this.data.nodes || []).find(n => n.id === g) || { id: g, label: `GPU ${g}`, experts: "" };
    const st = this.lastSnapshot.gpuStates[g] || { state: "idle", op_name: "Inactivo", layer: "", sub_op: "", start_c: 0, end_c: 0 };
    const gs = this.lastSnapshot.gpuStats[g] || { txQueued: 0, txInflight: 0, rxInflight: 0, routerStalled: 0 };
    const queuedList = (this.lastSnapshot.queuedByGpu[g] || []).slice(0, 30);
    const txInflightList = (this.lastSnapshot.txInflightByGpu[g] || []).slice(0, 30);
    const rxInflightList = (this.lastSnapshot.rxInflightByGpu[g] || []).slice(0, 30);
    const routerStalledList = (this.lastSnapshot.stalledByRouter[g] || []).slice(0, 30);
    return {
      node,
      state: st,
      stats: gs,
      queuedList,
      txInflightList,
      rxInflightList,
      routerStalledList,
      cycle
    };
  }

  setCycle(cycle) {
    if (!this.data) return;
    const maxC = this.data.max_cycle || 0;
    this.currentCycle = Math.max(0, Math.min(maxC, Math.round(cycle)));
    this.render();
    if (this.lastPointer) {
      this._updateHoverFromPointer(this.lastPointer.mx, this.lastPointer.my, this.lastPointer.clientX, this.lastPointer.clientY, false);
    }
  }

  resizeAndRender() {
    if (!this.canvas || !this.canvas.parentElement) return;
    const parent = this.canvas.parentElement;
    const dpr = window.devicePixelRatio || 1;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(320, rect.width || 600);
    const h = Math.max(540, rect.height || 580);

    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    this.ctx.resetTransform();
    this.ctx.scale(dpr, dpr);
    this.width = w;
    this.height = h;

    this.computeLayout();
    this.render();
  }

  // =========================================================================
  // Layout & Physical Link Geometry (1D / 2D / 3D Parity with TopologyCanvas)
  // =========================================================================
  computeLayout() {
    this.nodePositions = {};
    this.linkGeomMap = {};
    if (!this.data || !this.data.nodes || this.data.nodes.length === 0) return;

    const nodes = this.data.nodes;
    const n = nodes.length;
    const topo = (this.data.topology || "torus").toLowerCase();
    const dimsStr = String(this.data.net_dims || `${n}`);
    const w = this.width || 640;
    const h = this.height || 560;
    const cx = w / 2;
    const cy = h / 2;
    const nodeRadius = n <= 8 ? 27 : (n <= 16 ? 22 : 18);

    // 1. 3D Isometric Mesh / Torus
    const dimNums = dimsStr.match(/\d+/g) || [];
    if (dimNums.length === 3 &&
        parseInt(dimNums[0], 10) * parseInt(dimNums[1], 10) * parseInt(dimNums[2], 10) === n) {
      const kx = parseInt(dimNums[0], 10);
      const ky = parseInt(dimNums[1], 10);
      const kz = parseInt(dimNums[2], 10);

      const padX = Math.max(85, Math.min(130, w * 0.15));
      const padY = Math.max(78, Math.min(115, h * 0.16));
      const availW = Math.max(180, w - padX * 2);
      const availH = Math.max(180, h - padY * 2);

      const zSlopeX = 0.62;
      const zSlopeY = 0.48;
      const denomX = Math.max(1, (kx - 1) + (kz - 1) * zSlopeX);
      const denomY = Math.max(1, (ky - 1) + (kz - 1) * zSlopeY);

      const stepX = Math.min(200, availW / denomX);
      const stepY = Math.min(175, availH / denomY);
      const depthX = stepX * zSlopeX;
      const depthY = stepY * zSlopeY;

      const totalW = (kx - 1) * stepX + (kz - 1) * depthX;
      const minY = -(kz - 1) * depthY;
      const maxY = (ky - 1) * stepY;
      const originX = (w - totalW) / 2;
      const originY = (h - (maxY - minY)) / 2 - minY;
      const r3d = kz >= 3 || n > 12 ? 19 : 24;

      for (let z = 0; z < kz; z++) {
        for (let y = 0; y < ky; y++) {
          for (let x = 0; x < kx; x++) {
            const id = z * (kx * ky) + y * kx + x;
            if (id < n) {
              this.nodePositions[id] = {
                x: originX + x * stepX + z * depthX,
                y: originY + y * stepY - z * depthY,
                r: r3d,
                gridX: x,
                gridY: y,
                layerZ: z
              };
            }
          }
        }
      }
      this._precomputeLinkGeometries();
      return;
    }

    // 2. 2D Mesh / Torus (e.g. "4 2", "2 2", "4 4")
    let kx = n;
    let ky = 1;
    const m2d = dimsStr.match(/(\d+)[x\s](\d+)/);
    if (m2d) {
      kx = parseInt(m2d[1], 10);
      ky = parseInt(m2d[2], 10);
    } else if (topo === "mesh" && n === 8) {
      kx = 4; ky = 2;
    } else if (topo === "mesh" && n === 4) {
      kx = 2; ky = 2;
    }

    if (ky > 1) {
      const padX = Math.max(85, Math.min(125, w * 0.14));
      const padY = Math.max(85, Math.min(115, h * 0.17));
      const availW = Math.max(180, w - padX * 2);
      const availH = Math.max(160, h - padY * 2);
      const stepX = availW / Math.max(1, kx - 1);
      const stepY = availH / Math.max(1, ky - 1);

      for (let y = 0; y < ky; y++) {
        for (let x = 0; x < kx; x++) {
          const id = y * kx + x;
          if (id < n) {
            this.nodePositions[id] = {
              x: padX + x * stepX,
              y: padY + y * stepY,
              r: nodeRadius,
              gridX: x,
              gridY: y
            };
          }
        }
      }
      this._precomputeLinkGeometries();
      return;
    }

    // 3. 1D Torus / Ring (Circular Layout)
    const ringRadius = Math.max(100, Math.min(cx, cy) - Math.max(74, nodeRadius + 52));
    for (let i = 0; i < n; i++) {
      const angle = (2 * Math.PI * i) / n - Math.PI / 2;
      this.nodePositions[i] = {
        x: cx + ringRadius * Math.cos(angle),
        y: cy + ringRadius * Math.sin(angle),
        r: nodeRadius,
        angle
      };
    }
    this._precomputeLinkGeometries();
  }

  _canonicalLinkKey(u, v) {
    return u < v ? `${u}_${v}` : `${v}_${u}`;
  }

  _precomputeLinkGeometries() {
    this.linkGeomMap = {};
    if (!this.data || !this.data.links) return;
    const topo = (this.data.topology || "torus").toLowerCase();
    const dimsStr = String(this.data.net_dims || "");
    const is1DTorus = topo === "torus" && !dimsStr.includes(" ") && !dimsStr.includes("x");

    for (const l of this.data.links) {
      const p1 = this.nodePositions[l.src];
      const p2 = this.nodePositions[l.dst];
      if (!p1 || !p2) continue;

      const isWrap = l.type === "wraparound";
      const key = this._canonicalLinkKey(l.src, l.dst);
      let geom;
      if (isWrap) {
        let cpX, cpY;
        if (is1DTorus) {
          const cx = this.width / 2;
          const cy = this.height / 2;
          const midX = (p1.x + p2.x) / 2;
          const midY = (p1.y + p2.y) / 2;
          const dx = midX - cx;
          const dy = midY - cy;
          const dist = Math.hypot(dx, dy) || 1;
          cpX = midX + (dx / dist) * 74;
          cpY = midY + (dy / dist) * 74;
        } else {
          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const dist = Math.hypot(dx, dy) || 1;
          const nx = -dy / dist;
          const ny = dx / dist;
          const is3D = p1.layerZ !== undefined && p2.layerZ !== undefined;
          const offset = is3D ? 30 : 48;
          cpX = (p1.x + p2.x) / 2 + nx * offset;
          cpY = (p1.y + p2.y) / 2 + ny * offset;
        }
        geom = {
          key, src: l.src, dst: l.dst, isCurve: true, isWrap: true,
          x1: p1.x, y1: p1.y, cx: cpX, cy: cpY, x2: p2.x, y2: p2.y,
          link: l
        };
      } else {
        geom = {
          key, src: l.src, dst: l.dst, isCurve: false, isWrap: false,
          x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
          link: l
        };
      }
      this.linkGeomMap[key] = geom;
    }
  }

  _evalEdgePoint(geom, t, reverse) {
    const u = reverse ? (1 - t) : t;
    if (geom.isCurve) {
      const iu = 1 - u;
      const x = iu * iu * geom.x1 + 2 * iu * u * geom.cx + u * u * geom.x2;
      const y = iu * iu * geom.y1 + 2 * iu * u * geom.cy + u * u * geom.y2;
      let tx = 2 * iu * (geom.cx - geom.x1) + 2 * u * (geom.x2 - geom.cx);
      let ty = 2 * iu * (geom.cy - geom.y1) + 2 * u * (geom.y2 - geom.cy);
      if (reverse) { tx = -tx; ty = -ty; }
      const len = Math.hypot(tx, ty) || 1;
      return { x, y, nx: -ty / len, ny: tx / len };
    }
    const x = geom.x1 + u * (geom.x2 - geom.x1);
    const y = geom.y1 + u * (geom.y2 - geom.y1);
    let tx = geom.x2 - geom.x1;
    let ty = geom.y2 - geom.y1;
    if (reverse) { tx = -tx; ty = -ty; }
    const len = Math.hypot(tx, ty) || 1;
    return { x, y, nx: -ty / len, ny: tx / len };
  }

  // =========================================================================
  // O(log N) Cycle State Query Engine
  // =========================================================================
  _findGpuInterval(intervals, cycle) {
    if (!intervals || intervals.length === 0) return null;
    let lo = 0;
    let hi = intervals.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const iv = intervals[mid];
      if (cycle < iv[0]) {
        hi = mid - 1;
      } else if (cycle >= iv[1]) {
        lo = mid + 1;
      } else {
        return iv;
      }
    }
    return null;
  }

  _lowerBound(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  _upperBound(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  evaluateCycle(cycle) {
    const d = this.data;
    const numGpus = d.num_gpus || (d.nodes ? d.nodes.length : 0);
    const gpuIntervals = d.gpu_intervals || [];

    const gpuStates = new Array(numGpus);
    const stateCounts = { compute: 0, network: 0, stall: 0, idle: 0 };
    const gpuStats = Array.from({ length: numGpus }, () => ({
      txQueued: 0,
      txInflight: 0,
      rxInflight: 0,
      routerStalled: 0
    }));

    for (let g = 0; g < numGpus; g++) {
      const iv = this._findGpuInterval(gpuIntervals[g], cycle);
      if (iv) {
        const st = iv[2];
        gpuStates[g] = {
          state: st,
          start_c: iv[0],
          end_c: iv[1],
          op_name: iv[3],
          layer: iv[4],
          sub_op: iv[5]
        };
        if (stateCounts[st] !== undefined) stateCounts[st]++;
        else stateCounts.compute++;
      } else {
        gpuStates[g] = {
          state: "idle",
          start_c: 0,
          end_c: 0,
          op_name: "Inactivo",
          layer: "",
          sub_op: "Sin operación activa"
        };
        stateCounts.idle++;
      }
    }

    const queuedByGpu = Array.from({ length: numGpus }, () => []);
    const txInflightByGpu = Array.from({ length: numGpus }, () => []);
    const rxInflightByGpu = Array.from({ length: numGpus }, () => []);
    const stalledByRouter = Array.from({ length: numGpus }, () => []);
    const inflightByLink = {};
    const linkActivity = {};
    let queuedTotal = 0;
    let inflightTotal = 0;
    let stalledRouterTotal = 0;

    const pkts = d.packets;
    const routingPaths = d.routing_paths || {};

    if (pkts && pkts.c_creates && pkts.c_creates.length > 0) {
      const cCreates = pkts.c_creates;
      const cInjects = pkts.c_injects;
      const cReceives = pkts.c_receives;
      const pids = pkts.pids;
      const srcs = pkts.srcs;
      const dsts = pkts.dsts;
      const flitsArr = pkts.flits;
      const opsArr = pkts.ops;
      const layersArr = pkts.layers;
      const hopCyclesArr = pkts.hop_cycles || null;
      const maxSpan = d.max_packet_span || 0;

      const lo = this._lowerBound(cCreates, cycle - maxSpan);
      const hi = this._upperBound(cCreates, cycle);

      for (let i = lo; i < hi; i++) {
        const cr = cReceives[i];
        if (cr <= cycle) continue; // Already arrived
        const cc = cCreates[i];
        if (cc > cycle) continue;

        const ci = cInjects[i];
        const src = srcs[i];
        const dst = dsts[i];
        const flits = flitsArr ? flitsArr[i] : 9;
        const opName = opsArr ? opsArr[i] : "Scatter";
        const layer = layersArr ? layersArr[i] : "";
        const path = routingPaths[`${src}_${dst}`] || [src, dst];
        const hc = (hopCyclesArr && hopCyclesArr[i]) ? hopCyclesArr[i] : null;

        if (cycle < ci) {
          // Yellow: Created, waiting in NIC TX queue
          queuedTotal++;
          if (src >= 0 && src < numGpus) {
            gpuStats[src].txQueued++;
            queuedByGpu[src].push({
              kind: "queued",
              packetIdx: i,
              pid: pids[i],
              src,
              dst,
              c_create: cc,
              c_inject: ci,
              c_receive: cr,
              flits,
              op_name: opName,
              layer,
              hop_cycles: hc,
              path
            });
          }
        } else {
          // Blue: In-flight traversing links or stalled at an intermediate router
          inflightTotal++;
          const kin = this._computePacketKinematicsAtCycle({
            c_create: cc,
            c_inject: ci,
            c_receive: cr,
            path,
            hop_cycles: hc,
            src,
            dst
          }, cycle);

          const H = Math.max(1, path.length - 1);
          const hopFrom = kin.hopFrom;
          const hopTo = kin.hopTo;
          const lk = this._canonicalLinkKey(hopFrom, hopTo);

          if (!inflightByLink[lk]) inflightByLink[lk] = [];
          const pktObj = {
            kind: "inflight",
            packetIdx: i,
            pid: pids[i],
            src,
            dst,
            c_create: cc,
            c_inject: ci,
            c_receive: cr,
            flits,
            op_name: opName,
            layer,
            hop_cycles: hc,
            path,
            hops: H,
            hopIdx: kin.hopIdx,
            hopFrom,
            hopTo,
            progress: kin.progress,
            localP: kin.localP,
            subState: kin.subState,
            statusText: kin.statusText,
            isStalledAtRouter: kin.isStalledAtRouter,
            routerId: kin.routerId,
            hasExactHops: kin.hasExactHops,
            dwellHere: kin.dwellHere || 0,
            waitSoFar: kin.waitSoFar || 0,
            linkKey: lk
          };
          inflightByLink[lk].push(pktObj);

          if (src >= 0 && src < numGpus) {
            gpuStats[src].txInflight++;
            if (txInflightByGpu[src].length < 40) txInflightByGpu[src].push(pktObj);
          }
          if (dst >= 0 && dst < numGpus) {
            gpuStats[dst].rxInflight++;
            if (rxInflightByGpu[dst].length < 40) rxInflightByGpu[dst].push(pktObj);
          }
          if (kin.isStalledAtRouter) {
            stalledRouterTotal++;
            if (kin.routerId >= 0 && kin.routerId < numGpus) {
              gpuStats[kin.routerId].routerStalled++;
              if (stalledByRouter[kin.routerId].length < 40) stalledByRouter[kin.routerId].push(pktObj);
            }
          }

          if (!linkActivity[lk]) {
            const u = hopFrom < hopTo ? hopFrom : hopTo;
            const v = hopFrom < hopTo ? hopTo : hopFrom;
            linkActivity[lk] = { u, v, total: 0, transit: 0, stalled: 0, uToV: 0, vToU: 0, flits: 0, pids: [] };
          }
          const la = linkActivity[lk];
          la.total++;
          if (kin.isStalledAtRouter) la.stalled++;
          else la.transit++;
          la.flits += flits;
          if (hopFrom === la.u) la.uToV++;
          else la.vToU++;
          if (la.pids.length < 10) la.pids.push(pids[i]);
        }
      }
    }

    return {
      cycle,
      gpuStates,
      gpuStats,
      stateCounts,
      queuedByGpu,
      txInflightByGpu,
      rxInflightByGpu,
      stalledByRouter,
      inflightByLink,
      linkActivity,
      queuedTotal,
      inflightTotal,
      stalledRouterTotal
    };
  }

  // =========================================================================
  // Rendering Pipeline
  // =========================================================================
  render() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const theme = typeof window.getCanvasTheme === "function" ? window.getCanvasTheme() : null;
    const isDark = theme ? theme.isDark : false;

    this.renderedPackets = [];
    this.renderedLinks = [];

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = theme ? theme.bg : "#ffffff";
    ctx.fillRect(0, 0, w, h);

    if (!this.data || !this.data.nodes || this.data.nodes.length === 0) {
      return;
    }

    const snap = this.evaluateCycle(this.currentCycle);
    this.lastSnapshot = snap;

    if (typeof this.onCycleEvaluated === "function") {
      this.onCycleEvaluated(snap);
    }

    // 1. Render Physical Links (colored by instantaneous load & router contention)
    this._renderLinks(snap, theme, isDark);

    // 1.5. If a packet is pinned, overlay its full src -> ... -> dst route
    this._renderPinnedPacketRoute(theme, isDark);

    // 2. Render GPU Nodes colored by microarchitectural state at cycle C
    this._renderNodes(snap, theme, isDark);

    // 3. Render Yellow Queued Packet Balls (orbiting src GPU)
    this._renderQueuedPackets(snap, theme, isDark);

    // 4. Render Blue In-Flight & Router-Stalled Packet Balls
    this._renderInflightPackets(snap, theme, isDark);
  }

  _renderPinnedPacketRoute(theme, isDark) {
    if (!this.pinnedTarget || this.pinnedTarget.kind !== "packet") return;
    const details = this.getPinnedPacketLiveDetails(this.currentCycle);
    if (!details || !details.meta || !details.meta.path || details.meta.path.length < 2) return;

    const ctx = this.ctx;
    const path = details.meta.path;
    ctx.save();
    ctx.strokeStyle = isDark ? "#fbbf24" : "#d97706";
    ctx.lineWidth = 4.2;
    ctx.setLineDash([8, 4]);
    ctx.shadowColor = isDark ? "rgba(251, 191, 36, 0.75)" : "rgba(217, 119, 6, 0.45)";
    ctx.shadowBlur = 10;

    for (let h = 0; h < path.length - 1; h++) {
      const a = path[h];
      const b = path[h + 1];
      const lk = this._canonicalLinkKey(a, b);
      const geom = this.linkGeomMap[lk];
      ctx.beginPath();
      if (geom) {
        ctx.moveTo(geom.x1, geom.y1);
        if (geom.isCurve) ctx.quadraticCurveTo(geom.cx, geom.cy, geom.x2, geom.y2);
        else ctx.lineTo(geom.x2, geom.y2);
      } else {
        const p1 = this.nodePositions[a];
        const p2 = this.nodePositions[b];
        if (!p1 || !p2) continue;
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _renderLinks(snap, theme, isDark) {
    const ctx = this.ctx;
    const links = this.data.links || [];
    const hoveredLk = (this.hoveredTarget && this.hoveredTarget.kind === "link")
      ? this.hoveredTarget.key : null;

    for (const l of links) {
      const key = this._canonicalLinkKey(l.src, l.dst);
      const geom = this.linkGeomMap[key];
      if (!geom) continue;

      const act = snap.linkActivity[key] || {
        u: l.src < l.dst ? l.src : l.dst,
        v: l.src < l.dst ? l.dst : l.src,
        total: 0,
        transit: 0,
        stalled: 0,
        uToV: 0,
        vToU: 0,
        flits: 0,
        pids: []
      };
      const activeCount = act.total;
      const stalledCount = act.stalled || 0;
      const isHovered = hoveredLk === key;

      // 3-tier instantaneous contention color scale: free -> active -> warm -> congested
      let strokeColor;
      let glowColor = null;
      let badgeBorder = isDark ? "#38bdf8" : "#0284c7";
      let badgeTextCol = isDark ? "#7dd3fc" : "#0369a1";
      let lineWidth;

      if (stalledCount >= 2 || activeCount >= 6) {
        strokeColor = isDark ? "#f97316" : "#dc2626";
        glowColor = isDark ? "rgba(249, 115, 22, 0.55)" : "rgba(220, 38, 38, 0.35)";
        badgeBorder = strokeColor;
        badgeTextCol = isDark ? "#fdba74" : "#b91c1c";
        lineWidth = Math.min(6.4, 3.2 + Math.log2(activeCount + 1) * 1.15);
      } else if (stalledCount >= 1 || activeCount >= 3) {
        strokeColor = isDark ? "#fbbf24" : "#d97706";
        glowColor = isDark ? "rgba(251, 191, 36, 0.45)" : "rgba(217, 119, 6, 0.30)";
        badgeBorder = strokeColor;
        badgeTextCol = isDark ? "#fde68a" : "#92400e";
        lineWidth = Math.min(5.6, 2.8 + Math.log2(activeCount + 1) * 1.1);
      } else if (activeCount > 0) {
        strokeColor = isDark ? "#38bdf8" : "#0284c7";
        glowColor = isDark ? "rgba(56, 189, 248, 0.45)" : "rgba(2, 132, 199, 0.30)";
        lineWidth = Math.min(5.2, 2.5 + Math.log2(activeCount + 1) * 1.0);
      } else {
        strokeColor = geom.isWrap
          ? (isDark ? "rgba(147, 51, 234, 0.45)" : "rgba(124, 58, 237, 0.35)")
          : (isDark ? "#334155" : "#cbd5e1");
        lineWidth = geom.isWrap ? 1.8 : 1.7;
      }

      ctx.save();
      if (isHovered) {
        ctx.strokeStyle = theme ? theme.hoverEdgeStroke : "#0f172a";
        ctx.lineWidth = lineWidth + 2.4;
        ctx.shadowColor = isDark ? "rgba(248, 250, 252, 0.7)" : "rgba(15, 23, 42, 0.35)";
        ctx.shadowBlur = 8;
      } else {
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = lineWidth;
        if (glowColor) {
          ctx.shadowColor = glowColor;
          ctx.shadowBlur = 8;
        }
      }

      if (geom.isWrap && !isHovered) {
        ctx.setLineDash([5, 4]);
      }

      ctx.beginPath();
      ctx.moveTo(geom.x1, geom.y1);
      if (geom.isCurve) {
        ctx.quadraticCurveTo(geom.cx, geom.cy, geom.x2, geom.y2);
      } else {
        ctx.lineTo(geom.x2, geom.y2);
      }
      ctx.stroke();
      ctx.restore();

      // Subtle link load / contention badge
      const midPt = this._evalEdgePoint(geom, 0.5, false);
      if (activeCount > 0) {
        ctx.save();
        const badgeText = stalledCount > 0 ? `${act.transit}·${stalledCount}⏸` : `${activeCount}`;
        ctx.font = "bold 9px JetBrains Mono, monospace";
        const tw = ctx.measureText(badgeText).width + 8;
        const bx = midPt.x + midPt.nx * 13;
        const by = midPt.y + midPt.ny * 13;
        ctx.fillStyle = isDark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.94)";
        ctx.strokeStyle = badgeBorder;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.roundRect(bx - tw / 2, by - 7.5, tw, 15, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = badgeTextCol;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(badgeText, bx, by);
        ctx.restore();
      } else if (geom.isWrap) {
        ctx.save();
        ctx.fillStyle = isDark ? "rgba(192, 132, 252, 0.7)" : "rgba(124, 58, 237, 0.65)";
        ctx.font = "8.5px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("2c Wrap", midPt.x, midPt.y - 6);
        ctx.restore();
      }

      this.renderedLinks.push({
        key,
        geom,
        link: l,
        activity: act,
        lineWidth
      });
    }
  }

  _getGpuStateStyle(state, theme, isDark) {
    switch (state) {
      case "compute":
        return {
          fill: "#10b981",
          stroke: isDark ? "#6ee7b7" : "#047857",
          halo: "rgba(16, 185, 129, 0.28)",
          text: "#ffffff",
          shortLabel: "COMP"
        };
      case "network":
        return {
          fill: "#2563eb",
          stroke: isDark ? "#93c5fd" : "#1e40af",
          halo: "rgba(37, 99, 235, 0.30)",
          text: "#ffffff",
          shortLabel: "RED"
        };
      case "stall":
        return {
          fill: "#ef4444",
          stroke: isDark ? "#fca5a5" : "#991b1b",
          halo: "rgba(239, 68, 68, 0.32)",
          text: "#ffffff",
          shortLabel: "STALL"
        };
      default:
        return {
          fill: theme ? theme.nodeNeutralFill : (isDark ? "#1e293b" : "#f1f5f9"),
          stroke: theme ? theme.textMuted : "#64748b",
          halo: "rgba(100, 116, 139, 0.14)",
          text: theme ? theme.nodeNeutralText : (isDark ? "#e2e8f0" : "#0f172a"),
          shortLabel: "IDLE"
        };
    }
  }

  _renderNodes(snap, theme, isDark) {
    const ctx = this.ctx;
    const nodes = this.data.nodes;
    const hoveredNodeId = (this.hoveredTarget && this.hoveredTarget.kind === "node")
      ? this.hoveredTarget.nodeId : null;
    const pinnedGpuId = (this.pinnedTarget && this.pinnedTarget.kind === "gpu")
      ? this.pinnedTarget.gpuId : null;

    for (const n of nodes) {
      const p = this.nodePositions[n.id];
      if (!p) continue;
      const stInfo = snap.gpuStates[n.id] || { state: "idle" };
      const stStyle = this._getGpuStateStyle(stInfo.state, theme, isDark);
      const isHovered = hoveredNodeId === n.id;
      const isPinned = pinnedGpuId === n.id;

      ctx.save();

      // Pinned luminous selection ring
      if (isPinned) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r + 9.5, 0, 2 * Math.PI);
        ctx.strokeStyle = isDark ? "#fbbf24" : "#d97706";
        ctx.lineWidth = 3.2;
        ctx.shadowColor = isDark ? "rgba(251, 191, 36, 0.85)" : "rgba(217, 119, 6, 0.55)";
        ctx.shadowBlur = 12;
        ctx.stroke();
        ctx.shadowBlur = 0;
      }

      // Halo ring
      if (isHovered || stInfo.state !== "idle") {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r + (isHovered ? 7 : 4.5), 0, 2 * Math.PI);
        ctx.fillStyle = stStyle.halo;
        ctx.fill();
      }

      // Main GPU circle
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, 2 * Math.PI);
      ctx.fillStyle = stStyle.fill;
      ctx.fill();
      ctx.strokeStyle = isPinned
        ? (isDark ? "#fef08a" : "#b45309")
        : (isHovered ? (theme ? theme.nodeHoverHalo : "#ffffff") : stStyle.stroke);
      ctx.lineWidth = (isHovered || isPinned) ? 3.0 : 2.0;
      ctx.stroke();

      // GPU ID & State Tag
      ctx.fillStyle = stStyle.text;
      ctx.font = "bold 11px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`GPU ${n.id}`, p.x, p.y - 5);

      ctx.font = "bold 8.5px JetBrains Mono, monospace";
      ctx.fillText(stStyle.shortLabel, p.x, p.y + 7);

      // Router contention badge (top-left) when packets are stalled in this router
      const rStalled = (snap.gpuStats[n.id] && snap.gpuStats[n.id].routerStalled) || 0;
      if (rStalled > 0) {
        const badgeText = `⏸${rStalled}`;
        ctx.font = "bold 8.5px JetBrains Mono, monospace";
        const tw = ctx.measureText(badgeText).width + 8;
        const bx = p.x - p.r - 12;
        const by = p.y - p.r - 7;
        ctx.fillStyle = isDark ? "#7c2d12" : "#ffedd5";
        ctx.strokeStyle = isDark ? "#f97316" : "#ea580c";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(bx - tw / 2, by - 7.5, tw, 15, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isDark ? "#fed7aa" : "#9a3412";
        ctx.fillText(badgeText, bx, by);
      }

      // Expert badge below node (pushed slightly lower if yellow queue orbit exists)
      if (n.experts) {
        const hasQueue = (snap.gpuStats[n.id] && snap.gpuStats[n.id].txQueued > 0);
        const yOff = hasQueue ? (p.r + 24) : (p.r + 12);
        ctx.font = "8px JetBrains Mono, monospace";
        ctx.fillStyle = theme ? theme.textSecondary : "#64748b";
        let expStr = n.experts;
        if (expStr.length > 15) {
          expStr = expStr.replace(" + Shared", "+S").replace("Micro-Exp", "Exp");
        }
        ctx.fillText(expStr, p.x, p.y + yOff);
      }

      ctx.restore();
    }
  }

  _drawPinnedCallout(ctx, bx, by, pid, isDark) {
    ctx.save();
    const label = `PID #${pid}`;
    ctx.font = "bold 9px JetBrains Mono, monospace";
    const tw = ctx.measureText(label).width + 10;
    const tx = bx;
    const ty = by - 16;
    ctx.fillStyle = isDark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 251, 235, 0.96)";
    ctx.strokeStyle = isDark ? "#fbbf24" : "#d97706";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(tx - tw / 2, ty - 8, tw, 16, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = isDark ? "#fde68a" : "#92400e";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, tx, ty);
    ctx.restore();
  }

  _renderQueuedPackets(snap, theme, isDark) {
    const ctx = this.ctx;
    const hoveredPid = (this.hoveredTarget && this.hoveredTarget.kind === "packet")
      ? this.hoveredTarget.packet.pid : null;
    const pinnedPid = (this.pinnedTarget && this.pinnedTarget.kind === "packet")
      ? this.pinnedTarget.pid : null;
    const MAX_BALLS_PER_GPU = 24;

    for (let g = 0; g < snap.queuedByGpu.length; g++) {
      const list = snap.queuedByGpu[g];
      if (!list || list.length === 0) continue;
      const p = this.nodePositions[g];
      if (!p) continue;

      let drawList = list.slice(0, MAX_BALLS_PER_GPU);
      if (pinnedPid !== null && !drawList.some(item => item.pid === pinnedPid)) {
        const foundPinned = list.find(item => item.pid === pinnedPid);
        if (foundPinned) drawList[drawList.length - 1] = foundPinned;
      }

      const shownCount = drawList.length;
      const ring1Cap = 12;

      for (let i = 0; i < shownCount; i++) {
        const pkt = drawList[i];
        const ringIdx = i < ring1Cap ? 0 : 1;
        const idxInRing = ringIdx === 0 ? i : (i - ring1Cap);
        const countInRing = ringIdx === 0 ? Math.min(shownCount, ring1Cap) : (shownCount - ring1Cap);

        const orbitR = p.r + (ringIdx === 0 ? 10.5 : 19.5);
        const baseAngle = (p.angle !== undefined ? p.angle : -Math.PI / 2) + (ringIdx * Math.PI / 12);
        const angle = baseAngle + (2 * Math.PI * idxInRing) / Math.max(1, countInRing);

        const bx = p.x + orbitR * Math.cos(angle);
        const by = p.y + orbitR * Math.sin(angle);
        const isHov = hoveredPid === pkt.pid;
        const isPin = pinnedPid === pkt.pid;
        const ballR = isPin ? 6.8 : (isHov ? 6.2 : 4.2);

        ctx.save();
        if (isPin) {
          ctx.beginPath();
          ctx.arc(bx, by, ballR + 4.2, 0, 2 * Math.PI);
          ctx.strokeStyle = isDark ? "#fde047" : "#b45309";
          ctx.lineWidth = 2.2;
          ctx.shadowColor = "rgba(250, 204, 21, 0.95)";
          ctx.shadowBlur = 11;
          ctx.stroke();
        } else if (isHov) {
          ctx.shadowColor = "rgba(250, 204, 21, 0.9)";
          ctx.shadowBlur = 9;
        }
        ctx.beginPath();
        ctx.arc(bx, by, ballR, 0, 2 * Math.PI);
        ctx.fillStyle = "#facc15";
        ctx.fill();
        ctx.strokeStyle = (isHov || isPin) ? (isDark ? "#ffffff" : "#0f172a") : "#a16207";
        ctx.lineWidth = (isHov || isPin) ? 2.0 : 1.3;
        ctx.stroke();
        ctx.restore();

        if (isPin) {
          this._drawPinnedCallout(ctx, bx, by, pkt.pid, isDark);
        }

        this.renderedPackets.push({
          x: bx,
          y: by,
          r: ballR + 3,
          packet: pkt
        });
      }

      // Overflow badge (+N) when more than 24 packets are waiting in this NIC
      if (list.length > MAX_BALLS_PER_GPU) {
        const extra = list.length - MAX_BALLS_PER_GPU;
        const badgeText = `+${extra}`;
        ctx.save();
        ctx.font = "bold 9px JetBrains Mono, monospace";
        const tw = ctx.measureText(badgeText).width + 8;
        const bx = p.x + p.r + 16;
        const by = p.y - p.r - 8;
        ctx.fillStyle = isDark ? "#713f12" : "#fef08a";
        ctx.strokeStyle = "#a16207";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(bx - tw / 2, by - 7.5, tw, 15, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isDark ? "#fef08a" : "#713f12";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(badgeText, bx, by);
        ctx.restore();
      }
    }
  }

  _renderInflightPackets(snap, theme, isDark) {
    const ctx = this.ctx;
    const hoveredPid = (this.hoveredTarget && this.hoveredTarget.kind === "packet")
      ? this.hoveredTarget.packet.pid : null;
    const pinnedPid = (this.pinnedTarget && this.pinnedTarget.kind === "packet")
      ? this.pinnedTarget.pid : null;
    const MAX_BALLS_PER_LINK = 36;

    for (const [lk, list] of Object.entries(snap.inflightByLink)) {
      if (!list || list.length === 0) continue;
      let geom = this.linkGeomMap[lk];
      if (!geom) {
        const sample = list[0];
        const p1 = this.nodePositions[sample.hopFrom];
        const p2 = this.nodePositions[sample.hopTo];
        if (!p1 || !p2) continue;
        geom = {
          key: lk, src: sample.hopFrom, dst: sample.hopTo,
          isCurve: false, isWrap: false,
          x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y
        };
      }

      const fwd = [];
      const bwd = [];
      for (const pkt of list) {
        if (pkt.hopFrom === geom.src) fwd.push(pkt);
        else bwd.push(pkt);
      }

      const drawGroup = (group, reverse) => {
        let drawList = group.slice(0, MAX_BALLS_PER_LINK);
        if (pinnedPid !== null && !drawList.some(item => item.pid === pinnedPid)) {
          const foundPinned = group.find(item => item.pid === pinnedPid);
          if (foundPinned) drawList[drawList.length - 1] = foundPinned;
        }
        const dirSign = reverse ? -1 : 1;
        let stalledSlot = 0;
        let transitSlot = 0;

        for (let i = 0; i < drawList.length; i++) {
          const pkt = drawList[i];
          const isStalled = !!pkt.isStalledAtRouter;
          // Stalled packets park right at the router output port; transit packets move across the wire
          const t = isStalled
            ? Math.min(0.22, 0.14 + (stalledSlot % 3) * 0.025)
            : (0.16 + Math.max(0, Math.min(1, pkt.localP)) * 0.68);
          const pt = this._evalEdgePoint(geom, t, reverse);

          const slot = isStalled ? (stalledSlot++) : (transitSlot++);
          const laneIdx = slot % 5;
          const laneStep = laneIdx === 0 ? 0 : (Math.ceil(laneIdx / 2) * (laneIdx % 2 === 1 ? 1 : -1));
          const perpOffset = (fwd.length > 0 && bwd.length > 0 ? dirSign * 5.8 : 0) + laneStep * (isStalled ? 5.6 : 4.8);

          const bx = pt.x + pt.nx * perpOffset;
          const by = pt.y + pt.ny * perpOffset;
          const isHov = hoveredPid === pkt.pid;
          const isPin = pinnedPid === pkt.pid;
          const ballR = isPin ? 7.0 : (isHov ? 6.6 : 4.8);

          ctx.save();
          // Amber-blue contention halo for packets stalled inside a router
          if (isStalled) {
            ctx.beginPath();
            ctx.arc(bx, by, ballR + 3.0, 0, 2 * Math.PI);
            ctx.strokeStyle = isDark ? "#f59e0b" : "#ea580c";
            ctx.lineWidth = 2.0;
            ctx.shadowColor = "rgba(245, 158, 11, 0.85)";
            ctx.shadowBlur = 8;
            ctx.stroke();
          }

          if (isPin) {
            ctx.beginPath();
            ctx.arc(bx, by, ballR + 5.2, 0, 2 * Math.PI);
            ctx.strokeStyle = isDark ? "#fbbf24" : "#d97706";
            ctx.lineWidth = 2.4;
            ctx.shadowColor = "rgba(251, 191, 36, 0.95)";
            ctx.shadowBlur = 12;
            ctx.stroke();
          } else if (!isStalled) {
            ctx.shadowColor = isHov
              ? "rgba(56, 189, 248, 0.95)"
              : (isDark ? "rgba(56, 189, 248, 0.55)" : "rgba(2, 132, 199, 0.40)");
            ctx.shadowBlur = isHov ? 11 : 5;
          }

          ctx.beginPath();
          ctx.arc(bx, by, ballR, 0, 2 * Math.PI);
          ctx.fillStyle = isStalled
            ? (isDark ? "#3b82f6" : "#1d4ed8")
            : (isDark ? "#38bdf8" : "#0ea5e9");
          ctx.fill();
          ctx.strokeStyle = (isHov || isPin)
            ? (isDark ? "#ffffff" : "#0f172a")
            : (isStalled ? "#f59e0b" : "#0369a1");
          ctx.lineWidth = (isHov || isPin) ? 2.1 : 1.5;
          ctx.stroke();
          ctx.restore();

          if (isPin) {
            this._drawPinnedCallout(ctx, bx, by, pkt.pid, isDark);
          }

          this.renderedPackets.push({
            x: bx,
            y: by,
            r: ballR + 3.5,
            packet: pkt
          });
        }
      };

      drawGroup(fwd, false);
      drawGroup(bwd, true);
    }
  }

  // =========================================================================
  // Geometric Hit-Testing (Priority: 1. Packet Balls -> 2. GPUs -> 3. Links)
  // =========================================================================
  _pointToSegmentDistance(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  _pointToQuadraticBezierDistance(px, py, x1, y1, cx, cy, x2, y2, samples = 24) {
    let minDist = Infinity;
    let prevX = x1;
    let prevY = y1;
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const it = 1 - t;
      const curX = it * it * x1 + 2 * it * t * cx + t * t * x2;
      const curY = it * it * y1 + 2 * it * t * cy + t * t * y2;
      const d = this._pointToSegmentDistance(px, py, prevX, prevY, curX, curY);
      if (d < minDist) minDist = d;
      prevX = curX;
      prevY = curY;
    }
    return minDist;
  }

  handleMouseMove(e) {
    if (!this.data || !this.data.nodes) return;
    const rect = this.canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    this.lastPointer = { mx, my, clientX: e.clientX, clientY: e.clientY };
    this._updateHoverFromPointer(mx, my, e.clientX, e.clientY, true);
  }

  handleMouseLeave() {
    this.lastPointer = null;
    if (this.hoveredTarget !== null) {
      this.hoveredTarget = null;
      this.canvas.style.cursor = "default";
      this.hideTooltip();
      this.render();
    }
  }

  handleClick(e) {
    if (!this.data || !this.data.nodes || !this.lastSnapshot) return;
    const rect = this.canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    // 1. Highest Priority: Packet Balls
    let bestPkt = null;
    let bestPktDist = Infinity;
    for (let i = this.renderedPackets.length - 1; i >= 0; i--) {
      const rp = this.renderedPackets[i];
      const d = Math.hypot(mx - rp.x, my - rp.y);
      if (d <= rp.r + 2 && d < bestPktDist) {
        bestPktDist = d;
        bestPkt = rp.packet;
      }
    }
    if (bestPkt) {
      const idx = bestPkt.packetIdx !== undefined ? bestPkt.packetIdx : this._findPacketIndexByPid(bestPkt.pid);
      const meta = idx >= 0 ? this._buildPacketMetaFromIndex(idx) : null;
      this.pinnedTarget = { kind: "packet", pid: bestPkt.pid, packetIdx: idx, meta };
      this.render();
      if (typeof this.onSelectionChanged === "function") {
        this.onSelectionChanged(this.pinnedTarget);
      }
      return;
    }

    // 2. Second Priority: GPU Nodes
    for (const n of this.data.nodes) {
      const p = this.nodePositions[n.id];
      if (!p) continue;
      if (Math.hypot(mx - p.x, my - p.y) <= p.r + 5) {
        this.pinGpu(n.id);
        return;
      }
    }
  }

  _updateHoverFromPointer(mx, my, clientX, clientY, allowRerender) {
    if (!this.data || !this.lastSnapshot) return;

    // 1. Highest Priority: Packet Balls (search in reverse so top-drawn balls win)
    let bestPkt = null;
    let bestPktDist = Infinity;
    for (let i = this.renderedPackets.length - 1; i >= 0; i--) {
      const rp = this.renderedPackets[i];
      const d = Math.hypot(mx - rp.x, my - rp.y);
      if (d <= rp.r && d < bestPktDist) {
        bestPktDist = d;
        bestPkt = rp.packet;
      }
    }

    if (bestPkt) {
      const changed = !this.hoveredTarget ||
        this.hoveredTarget.kind !== "packet" ||
        this.hoveredTarget.packet.pid !== bestPkt.pid;
      this.hoveredTarget = { kind: "packet", packet: bestPkt };
      this.canvas.style.cursor = "pointer";
      if (changed && allowRerender) this.render();
      this._showPacketTooltip(bestPkt, clientX, clientY);
      return;
    }

    // 2. Second Priority: GPU Nodes
    let foundNode = null;
    for (const n of this.data.nodes) {
      const p = this.nodePositions[n.id];
      if (!p) continue;
      if (Math.hypot(mx - p.x, my - p.y) <= p.r + 4) {
        foundNode = n;
        break;
      }
    }

    if (foundNode) {
      const changed = !this.hoveredTarget ||
        this.hoveredTarget.kind !== "node" ||
        this.hoveredTarget.nodeId !== foundNode.id;
      this.hoveredTarget = { kind: "node", nodeId: foundNode.id };
      this.canvas.style.cursor = "pointer";
      if (changed && allowRerender) this.render();
      this._showNodeTooltip(foundNode, clientX, clientY);
      return;
    }

    // 3. Third Priority: Physical Links
    let bestLink = null;
    let bestLinkDist = Infinity;
    for (const rl of this.renderedLinks) {
      const g = rl.geom;
      const d = g.isCurve
        ? this._pointToQuadraticBezierDistance(mx, my, g.x1, g.y1, g.cx, g.cy, g.x2, g.y2)
        : this._pointToSegmentDistance(mx, my, g.x1, g.y1, g.x2, g.y2);
      const tol = Math.max(8, (rl.lineWidth || 2) / 2 + 5);
      if (d <= tol && d < bestLinkDist) {
        bestLinkDist = d;
        bestLink = rl;
      }
    }

    if (bestLink) {
      const changed = !this.hoveredTarget ||
        this.hoveredTarget.kind !== "link" ||
        this.hoveredTarget.key !== bestLink.key;
      this.hoveredTarget = { kind: "link", key: bestLink.key, data: bestLink };
      this.canvas.style.cursor = "pointer";
      if (changed && allowRerender) this.render();
      this._showLinkTooltip(bestLink, clientX, clientY);
      return;
    }

    // Nothing hovered
    if (this.hoveredTarget !== null) {
      this.hoveredTarget = null;
      this.canvas.style.cursor = "default";
      this.hideTooltip();
      if (allowRerender) this.render();
    }
  }

  // =========================================================================
  // Rich Cycle-Specific Tooltips
  // =========================================================================
  _showPacketTooltip(pkt, clientX, clientY) {
    if (!this.tooltip) return;
    const C = this.currentCycle;
    const bytes = (pkt.flits || 9) * 32;
    const pathStr = (pkt.path || [pkt.src, pkt.dst]).map(id => `G${id}`).join(" → ");
    const hops = Math.max(1, (pkt.path ? pkt.path.length - 1 : 1));
    const layerText = pkt.layer ? pkt.layer : "—";
    const totalQueue = Math.max(0, pkt.c_inject - pkt.c_create);

    let statusHtml = "";
    let badgeHtml = "";
    if (pkt.kind === "queued") {
      const waitedSoFar = Math.max(0, C - pkt.c_create);
      badgeHtml = `<span class="badge badge-construction">Cola NIC · GPU ${pkt.src}</span>`;
      statusHtml = `
        <div class="tooltip-row"><span>Estado en ciclo ${C.toLocaleString()}:</span> <strong style="color:var(--warning);">En Cola NIC de GPU ${pkt.src}</strong></div>
        <div class="tooltip-row"><span>Creado en ciclo:</span> <strong class="mono">${pkt.c_create.toLocaleString()} c</strong></div>
        <div class="tooltip-row"><span>Esperando hasta ahora:</span> <strong class="mono" style="color:var(--warning);">${waitedSoFar.toLocaleString()} c</strong> <span style="color:var(--text-muted);">(total cola: ${totalQueue.toLocaleString()} c)</span></div>
        <div class="tooltip-row"><span>Inyección prevista:</span> <strong class="mono">${pkt.c_inject.toLocaleString()} c</strong></div>
      `;
    } else {
      const flightSoFar = Math.max(0, C - pkt.c_inject);
      const totalFlight = Math.max(1, pkt.c_receive - pkt.c_inject);
      const pct = Math.min(100, Math.max(0, Math.round(pkt.progress * 100)));
      const isStalled = !!pkt.isStalledAtRouter;
      badgeHtml = isStalled
        ? `<span class="badge badge-construction">Contención · Router ${pkt.routerId}</span>`
        : `<span class="badge badge-scatter">${pkt.hasExactHops ? "En Vuelo NoC (Exacto)" : "En Vuelo NoC"}</span>`;
      const stateLabel = pkt.statusText || `En Vuelo (Enlace G${pkt.hopFrom} → G${pkt.hopTo})`;
      statusHtml = `
        <div class="tooltip-row"><span>Estado en ciclo ${C.toLocaleString()}:</span> <strong style="color:${isStalled ? "var(--warning)" : "var(--accent)"};">${stateLabel}</strong></div>
        <div class="tooltip-row"><span>Inyectado en ciclo:</span> <strong class="mono">${pkt.c_inject.toLocaleString()} c</strong> <span style="color:var(--text-muted);">(esperó ${totalQueue.toLocaleString()} c en NIC)</span></div>
        <div class="tooltip-row"><span>En vuelo hasta ahora:</span> <strong class="mono" style="color:var(--accent);">${flightSoFar.toLocaleString()} c</strong> <span style="color:var(--text-muted);">(total red: ${totalFlight.toLocaleString()} c)</span></div>
        <div class="tooltip-row"><span>Progreso de ruta:</span> <strong class="mono">${pct}%</strong> · Llegada en <strong class="mono">${pkt.c_receive.toLocaleString()} c</strong></div>
      `;
    }

    this.tooltip.innerHTML = `
      <div class="tooltip-header">
        ${badgeHtml}
        <span class="tooltip-gpu mono">PID #${pkt.pid}</span>
      </div>
      <div class="tooltip-body">
        <div class="tooltip-row"><span>Colectiva / Capa:</span> <strong>${pkt.op_name} · ${layerText}</strong></div>
        <div class="tooltip-row"><span>Tamaño Paquete:</span> <strong class="mono">${pkt.flits} flits / ${bytes} B</strong></div>
        <div class="tooltip-row"><span>Ruta (${hops} salto${hops !== 1 ? "s" : ""}):</span> <strong class="mono">${pathStr}</strong></div>
        ${statusHtml}
        <div class="tooltip-row" style="margin-top:4px;opacity:0.85;"><em>Clic para fijar seguimiento en Inspector Lateral</em></div>
      </div>
    `;
    this._positionTooltip(clientX, clientY);
  }

  _showNodeTooltip(node, clientX, clientY) {
    if (!this.tooltip || !this.lastSnapshot) return;
    const C = this.currentCycle;
    const st = this.lastSnapshot.gpuStates[node.id] || { state: "idle", op_name: "Inactivo", layer: "", sub_op: "", start_c: 0, end_c: 0 };
    const gs = this.lastSnapshot.gpuStats[node.id] || { txQueued: 0, txInflight: 0, rxInflight: 0 };

    const stateMeta = {
      compute: { label: "Cómputo", cls: "badge-calc", color: "var(--success)" },
      network: { label: "Red / Colectiva", cls: "badge-scatter", color: "var(--accent)" },
      stall: { label: "Stall / Barrera", cls: "badge-allreduce", color: "var(--danger)" },
      idle: { label: "Inactivo", cls: "badge-neutral", color: "var(--text-muted)" }
    }[st.state] || { label: "Inactivo", cls: "badge-neutral", color: "var(--text-muted)" };

    const blockDur = Math.max(0, st.end_c - st.start_c);
    const elapsedInBlock = blockDur > 0 ? Math.max(0, C - st.start_c) : 0;
    const blockPct = blockDur > 0 ? Math.min(100, Math.round((elapsedInBlock / blockDur) * 100)) : 0;

    this.tooltip.innerHTML = `
      <div class="tooltip-header">
        <span class="badge ${stateMeta.cls}">${stateMeta.label}</span>
        <span class="tooltip-gpu mono">GPU ${node.id} · Ciclo ${C.toLocaleString()}</span>
      </div>
      <div class="tooltip-body">
        <div class="tooltip-row"><span>Expertos:</span> <strong>${node.experts || "—"}</strong></div>
        <div class="tooltip-row"><span>Operación / Capa:</span> <strong style="color:${stateMeta.color};">${st.op_name}${st.layer ? ` · ${st.layer}` : ""}</strong></div>
        <div class="tooltip-row"><span>Detalle sub-op:</span> <strong>${st.sub_op || "—"}</strong></div>
        ${blockDur > 0 ? `<div class="tooltip-row"><span>Progreso bloque:</span> <strong class="mono">${elapsedInBlock.toLocaleString()} / ${blockDur.toLocaleString()} c (${blockPct}%)</strong></div>` : ""}
        <div class="tooltip-row"><span>Cola NIC TX (Amarillos):</span> <strong class="mono" style="color:var(--warning);">${gs.txQueued.toLocaleString()} pkts</strong></div>
        <div class="tooltip-row"><span>Emitidos en vuelo (TX):</span> <strong class="mono" style="color:var(--accent);">${gs.txInflight.toLocaleString()} pkts</strong></div>
        <div class="tooltip-row"><span>Entrantes en vuelo (RX):</span> <strong class="mono" style="color:var(--accent);">${gs.rxInflight.toLocaleString()} pkts</strong></div>
      </div>
    `;
    this._positionTooltip(clientX, clientY);
  }

  _showLinkTooltip(rl, clientX, clientY) {
    if (!this.tooltip) return;
    const C = this.currentCycle;
    const l = rl.link;
    const act = rl.activity;
    const isWrap = l.type === "wraparound";
    const typeLabel = isWrap ? "Wrap-Around Dateline (2c)" : "Enlace Vecino (1c)";
    const pidsStr = act.pids.length > 0
      ? act.pids.map(p => `#${p}`).join(", ") + (act.total > act.pids.length ? ` (+${act.total - act.pids.length} más)` : "")
      : "Ninguno en este ciclo";

    const transitCnt = act.transit !== undefined ? act.transit : act.total;
    const stalledCnt = act.stalled || 0;
    const statusBadge = stalledCnt >= 2
      ? `<span class="badge badge-allreduce">Congestionado</span>`
      : (stalledCnt >= 1 ? `<span class="badge badge-construction">Contención</span>` : `<span class="badge ${isWrap ? "badge-allreduce" : "badge-scatter"}">${isWrap ? "Wrap-Around" : "Enlace Físico"}</span>`);

    this.tooltip.innerHTML = `
      <div class="tooltip-header">
        ${statusBadge}
        <span class="tooltip-gpu mono">Router ${act.u} ↔ Router ${act.v}</span>
      </div>
      <div class="tooltip-body">
        <div class="tooltip-row"><span>Tipo de enlace:</span> <strong>${typeLabel}</strong></div>
        <div class="tooltip-row"><span>En tránsito en ciclo ${C.toLocaleString()}:</span> <strong class="mono" style="color:var(--accent);">${transitCnt} pkts</strong> <span style="color:var(--text-muted);">(${act.flits} flits totales)</span></div>
        <div class="tooltip-row"><span>Retenidos esperando enlace:</span> <strong class="mono" style="color:${stalledCnt > 0 ? "var(--warning)" : "var(--text-muted)"};">${stalledCnt} pkts</strong></div>
        <div class="tooltip-row"><span>Sentido direccional:</span> <strong class="mono">G${act.u}→G${act.v}: ${act.uToV} | G${act.v}→G${act.u}: ${act.vToU}</strong></div>
        <div class="tooltip-row"><span>PIDs activos:</span> <strong class="mono">${pidsStr}</strong></div>
      </div>
    `;
    this._positionTooltip(clientX, clientY);
  }

  _positionTooltip(clientX, clientY) {
    this.tooltip.classList.remove("hidden");
    const tipRect = this.tooltip.getBoundingClientRect();
    let left = clientX + 15;
    let top = clientY + 15;

    if (left + tipRect.width > window.innerWidth - 10) {
      left = clientX - tipRect.width - 15;
    }
    if (top + tipRect.height > window.innerHeight - 10) {
      top = window.innerHeight - tipRect.height - 10;
    }

    this.tooltip.style.left = `${Math.max(10, left)}px`;
    this.tooltip.style.top = `${Math.max(10, top)}px`;
  }

  hideTooltip() {
    if (this.tooltip) {
      this.tooltip.classList.add("hidden");
    }
  }
}

