/* ============================================================
   KEEPLOCAL — collab.js
   Peer-to-Peer Live Collaboration Engine (Trystero + Yjs)
   100% Serverless, Zero-Backend, End-to-End Encrypted
   ============================================================ */

(function (global) {
	"use strict";

	// Default peer color palette (vibrant, accessible, high contrast)
	const PEER_COLORS = [
		"#10B981", // Emerald
		"#3B82F6", // Blue
		"#8B5CF6", // Purple
		"#F59E0B", // Amber
		"#EC4899", // Pink
		"#06B6D4", // Cyan
		"#F97316", // Orange
		"#14B8A6"  // Teal
	];

	function hexToRgba(hex, alpha = 0.25) {
		if (!hex || typeof hex !== "string") return `rgba(16, 185, 129, ${alpha})`;
		let clean = hex.replace("#", "");
		if (clean.length === 3) {
			clean = clean.split("").map(c => c + c).join("");
		}
		const num = parseInt(clean, 16);
		if (isNaN(num)) return `rgba(16, 185, 129, ${alpha})`;
		const r = (num >> 16) & 255;
		const g = (num >> 8) & 255;
		const b = num & 255;
		return `rgba(${r}, ${g}, ${b}, ${alpha})`;
	}

	function showCollabNotice(title, message) {
		if (typeof global.showAlertModal === "function") {
			global.showAlertModal(title, message);
		} else if (typeof alert === "function") {
			alert(`${title}: ${message}`);
		}
	}

	function flattenCollabNotes(nodes, prefix = "", out = []) {
		if (!Array.isArray(nodes)) return out;
		const binRe = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|pdf|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp|rtf|mp3|wav|ogg|m4a|flac|mp4|webm|mov)$/i;
		for (const n of nodes) {
			if (!n) continue;
			if (n.type === "file") {
				if (!n.isBinary && !binRe.test(n.name || "")) {
					out.push({
						id: n.id,
						name: n.name,
						path: prefix ? `${prefix} / ${n.name}` : n.name
					});
				}
			} else if (n.type === "folder" && Array.isArray(n.children)) {
				const nextPrefix = prefix ? `${prefix} / ${n.name}` : n.name;
				flattenCollabNotes(n.children, nextPrefix, out);
			}
		}
		return out;
	}

	/**
	 * Computes pixel coordinates of caret in a textarea for live cursor tracking.
	 */
	function getTextareaCaretCoordinates(element, position) {
		if (typeof window === "undefined" || !document || !element) {
			return { top: 0, left: 0, height: 20 };
		}

		let mirror = document.getElementById("textareaCaretMirror");
		if (!mirror) {
			mirror = document.createElement("div");
			mirror.id = "textareaCaretMirror";
			mirror.style.position = "absolute";
			mirror.style.visibility = "hidden";
			mirror.style.whiteSpace = "pre-wrap";
			mirror.style.wordWrap = "break-word";
			mirror.style.overflow = "hidden";
			mirror.style.top = "0";
			mirror.style.left = "-9999px";
			document.body.appendChild(mirror);
		}

		const style = window.getComputedStyle(element);
		const properties = [
			"direction", "boxSizing", "width", "height", "overflowX", "overflowY",
			"borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
			"paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
			"fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize",
			"fontSizeAdjust", "lineHeight", "fontFamily", "textAlign", "textTransform",
			"textIndent", "textDecoration", "letterSpacing", "wordSpacing", "tabSize"
		];

		properties.forEach(p => {
			mirror.style[p] = style[p];
		});

		const text = element.value.substring(0, position);
		mirror.textContent = text;

		const span = document.createElement("span");
		span.textContent = element.value.substring(position) || ".";
		mirror.appendChild(span);

		const coordinates = {
			top: span.offsetTop + parseInt(style.borderTopWidth || "0", 10),
			left: span.offsetLeft + parseInt(style.borderLeftWidth || "0", 10),
			height: parseInt(style.lineHeight || style.fontSize || "20", 10) || 20
		};

		return coordinates;
	}

	/**
	 * Fast prefix/suffix diff algorithm to synchronize a string to a Y.Text instance.
	 * Dispatches minimal deletion and insertion operations in a single local transaction.
	 */
	function syncStringToYText(ytext, newStr) {
		if (!ytext) return;
		const oldStr = ytext.toString();
		if (oldStr === newStr) return;

		let start = 0;
		const oldLen = oldStr.length;
		const newLen = newStr.length;

		// Common prefix
		while (start < oldLen && start < newLen && oldStr[start] === newStr[start]) {
			start++;
		}

		// Common suffix
		let oldEnd = oldLen;
		let newEnd = newLen;
		while (oldEnd > start && newEnd > start && oldStr[oldEnd - 1] === newStr[newEnd - 1]) {
			oldEnd--;
			newEnd--;
		}

		const deleteCount = oldEnd - start;
		const insertText = newStr.slice(start, newEnd);

		if (deleteCount === 0 && insertText.length === 0) return;

		ytext.doc.transact(() => {
			if (deleteCount > 0) {
				ytext.delete(start, deleteCount);
			}
			if (insertText.length > 0) {
				ytext.insert(start, insertText);
			}
		}, "local");
	}

	/**
	 * Adjusts a local cursor position according to incoming Yjs delta operations.
	 */
	function adjustCursorPosition(pos, delta) {
		if (!Array.isArray(delta)) return pos;
		let newPos = pos;
		let curr = 0;
		for (const op of delta) {
			if (op.retain) {
				curr += op.retain;
			} else if (op.insert) {
				const len = typeof op.insert === "string" ? op.insert.length : 1;
				if (curr <= pos) {
					newPos += len;
				}
				curr += len;
			} else if (op.delete) {
				if (curr < pos) {
					newPos -= Math.min(op.delete, pos - curr);
				}
			}
		}
		return Math.max(0, newPos);
	}

	/**
	 * Adapts Trystero's makeAction to provide a consistent send(data, targetPeerId)
	 * and on(callback) interface across both modern (object) and legacy (array) Trystero versions.
	 */
	function createActionBridge(room, actionName) {
		if (!room || typeof room.makeAction !== "function") {
			console.error(`[KeepLocalCollab] room.makeAction is not available for ${actionName}`);
			return { send: () => Promise.resolve(), on: () => () => {} };
		}

		const raw = room.makeAction(actionName);

		// Legacy array form: [send, on]
		if (Array.isArray(raw)) {
			const [rawSend, rawOn] = raw;
			return {
				send: (data, targetPeerId) => {
					if (targetPeerId) {
						rawSend(data, targetPeerId);
					} else {
						rawSend(data);
					}
					return Promise.resolve();
				},
				on: (callback) => {
					rawOn((data, peerId) => callback(data, peerId));
				}
			};
		}

		// Modern object form (Trystero 0.27+): { send, onMessage }
		if (raw && typeof raw === "object") {
			return {
				send: (data, targetPeerId) => {
					const opts = targetPeerId ? { target: targetPeerId } : undefined;
					return raw.send(data, opts).catch((err) => {
						console.warn(`[KeepLocalCollab] Action ${actionName} send error:`, err);
					});
				},
				on: (callback) => {
					if (typeof raw.onMessage === "function") {
						raw.onMessage((data, context) => {
							const peerId = typeof context === "string" ? context : (context?.peerId || "");
							callback(data, peerId);
						});
					}
				}
			};
		}

		return { send: () => Promise.resolve(), on: () => () => {} };
	}

	// ============================================================
	// TRYSTERO + YJS PROVIDER
	// ============================================================

	class KeepLocalTrysteroProvider {
		constructor(roomId, ydoc, options = {}) {
			this.roomId = roomId;
			this.ydoc = ydoc;
			this.strategy = options.strategy || "torrent";
			this.appId = options.appId || "keeplocal-p2p";
			this.password = options.password || undefined;
			this.userMeta = options.userMeta || { name: "Peer", color: PEER_COLORS[0], isHost: false, clientId: "" };

			this.peers = new Map(); // peerId -> { peerId, clientId, name, color, cursor, activeFile, isHost, hasAwareness, hasSynced, relayedVia, lastSeen }
			this.selfPeerId = null;
			this.isDestroyed = false;
			this._syncSeq = 0;
			this._seenSyncIds = new Set();
			this._peerRetryTimers = new Map();
			this._heartbeatTimer = null;

			// Callbacks
			this.onPeersChange = options.onPeersChange || null;
			this.onStatusChange = options.onStatusChange || null;
			this.onSyncComplete = options.onSyncComplete || null;
			this.getAwarenessExtra = options.getAwarenessExtra || null;
			this.joinFn = options.joinFn || null;

			this._initRoom();
		}

		_colorForPeer(peerId) {
			if (!peerId) return PEER_COLORS[0];
			let hash = 0;
			for (let i = 0; i < peerId.length; i++) {
				hash = ((hash << 5) - hash) + peerId.charCodeAt(i);
			}
			return PEER_COLORS[Math.abs(hash) % PEER_COLORS.length];
		}

		_recordSyncId(msgId) {
			if (!msgId) return false;
			if (this._seenSyncIds.has(msgId)) return true;
			if (this._seenSyncIds.size >= 500) {
				const firstKey = this._seenSyncIds.values().next().value;
				if (firstKey !== undefined) this._seenSyncIds.delete(firstKey);
			}
			this._seenSyncIds.add(msgId);
			return false;
		}

		getConnectedPeerIds() {
			if (!this.room || typeof this.room.getPeers !== "function") return [];
			try {
				const peers = this.room.getPeers();
				return peers ? Object.keys(peers) : [];
			} catch (_) {
				return [];
			}
		}

		_clearPeerRetryTimers(peerId) {
			const timers = this._peerRetryTimers.get(peerId);
			if (timers) {
				timers.forEach(t => clearTimeout(t));
				this._peerRetryTimers.delete(peerId);
			}
		}

		_dedupByClientId(clientId, keepPeerId) {
			if (!clientId) return;
			for (const [k, existing] of Array.from(this.peers.entries())) {
				if (k === keepPeerId) continue;
				if (existing.clientId === clientId) {
					this._clearPeerRetryTimers(k);
					this.peers.delete(k);
				}
			}
		}

		_buildAwarenessPayload(extra = {}, includeRelay = true) {
			const baseExtra = (typeof this.getAwarenessExtra === "function") ? (this.getAwarenessExtra() || {}) : {};
			const payload = {
				kind: "state",
				peerId: this.selfPeerId || "",
				clientId: this.userMeta.clientId || "",
				name: this.userMeta.name,
				color: this.userMeta.color,
				isHost: !!this.userMeta.isHost,
				...baseExtra,
				...extra
			};
			if (includeRelay) {
				const now = Date.now();
				const directSet = new Set(this.getConnectedPeerIds());
				const known = [];
				for (const p of this.peers.values()) {
					if (!p || !p.hasAwareness) continue;
					if (!p.relayedVia && directSet.size > 0 && !directSet.has(p.peerId)) continue;
					if (now - (p.lastSeen || 0) > 16000) continue;
					known.push({
						peerId: p.peerId,
						clientId: p.clientId || "",
						name: p.name,
						color: p.color,
						isHost: !!p.isHost,
						activeFile: p.activeFile || null,
						isEditing: !!(p.cursor && (now - (p.cursor.updatedAt || 0) < 12000)),
						ageMs: Math.max(0, now - (p.lastSeen || now))
					});
					if (known.length >= 16) break;
				}
				payload.knownPeers = known;
			}
			return payload;
		}

		_initRoom() {
			const collabLib = global.KeepLocalCollab;
			if (!collabLib) {
				console.error("[KeepLocalCollab] Collab bundle not loaded.");
				return;
			}

			const joinFn = typeof this.joinFn === "function"
				? this.joinFn
				: ((this.strategy === "nostr" && typeof collabLib.joinRoomNostr === "function")
					? collabLib.joinRoomNostr
					: collabLib.joinRoomTorrent);

			if (typeof joinFn !== "function") {
				console.error("[KeepLocalCollab] No valid joinRoom strategy found.");
				return;
			}

			const roomConfig = { appId: this.appId };
			if (this.password && this.password.trim().length > 0) {
				roomConfig.password = this.password.trim();
			}

			try {
				this.room = joinFn(roomConfig, this.roomId);
			} catch (err) {
				console.error("[KeepLocalCollab] Failed to join room:", err);
				if (this.onStatusChange) this.onStatusChange("error", err.message);
				return;
			}

			if (typeof this.room.getSelf === "function") {
				this.room.getSelf().then((selfInfo) => {
					if (!this.isDestroyed && selfInfo?.peerId) {
						this.selfPeerId = selfInfo.peerId;
						if (this.getConnectedPeerIds().length > 0) {
							this.broadcastAwareness();
						}
					}
				}).catch(() => {});
			}

			// Register actions via bridge (supporting Trystero 0.27+ and legacy)
			const syncAction = createActionBridge(this.room, "y-sync");
			const awarenessAction = createActionBridge(this.room, "y-awareness");

			this._sendSync = (data, targetPeerId) => syncAction.send(data, targetPeerId);
			this._sendAwareness = (data, targetPeerId) => awarenessAction.send(data, targetPeerId);

			const handlePeerConnected = (context) => {
				if (this.isDestroyed) return;
				const peerId = typeof context === "string" ? context : (context?.peerId || "");
				if (!peerId || (this.selfPeerId && peerId === this.selfPeerId)) return;

				if (!this.peers.has(peerId)) {
					console.log(`[KeepLocalCollab] Peer connected: ${peerId}`);
					this.peers.set(peerId, {
						peerId,
						clientId: "",
						name: "Connecting…",
						color: this._colorForPeer(peerId),
						cursor: null,
						activeFile: null,
						isHost: false,
						hasAwareness: false,
						hasSynced: false,
						relayedVia: null,
						lastSeen: Date.now()
					});
				} else {
					const cur = this.peers.get(peerId);
					if (cur.relayedVia) cur.relayedVia = null;
					cur.lastSeen = Date.now();
				}

				const pushHandshake = (askAwareness) => {
					if (this.isDestroyed) return;
					const sv = collabLib.Y.encodeStateVector(this.ydoc);
					this._sendSync({ type: "sync-step-1", sv: Array.from(sv) }, peerId);
					this._sendAwareness(this._buildAwarenessPayload({ requestAwareness: askAwareness }), peerId);
				};

				pushHandshake(true);

				// Automatic retries handle WebRTC/DTLS channel & reload timing races
				this._clearPeerRetryTimers(peerId);
				const timers = [350, 1100, 2600, 5000].map((delay) => {
					const t = setTimeout(() => {
						if (this.isDestroyed) return;
						const cur = this.peers.get(peerId);
						if (!cur || !cur.hasAwareness || !cur.hasSynced) {
							pushHandshake(!cur || !cur.hasAwareness);
						}
					}, delay);
					if (t && typeof t.unref === "function") t.unref();
					return t;
				});
				this._peerRetryTimers.set(peerId, timers);

				if (this.onPeersChange) this.onPeersChange(this.getPeersList());
				if (this.onStatusChange) this.onStatusChange("connected", this.getPeerCount());
			};

			// When peer joins or upgrades from virtual/pending to active:
			if (typeof this.room.onPeerJoin === "function") {
				this.room.onPeerJoin(handlePeerConnected);
			}
			if (typeof this.room.onPeerActivated === "function") {
				this.room.onPeerActivated(handlePeerConnected);
			}

			// When peer leaves:
			if (typeof this.room.onPeerLeave === "function") {
				this.room.onPeerLeave((context) => {
					const peerId = typeof context === "string" ? context : (context?.peerId || "");
					if (!peerId) return;
					console.log(`[KeepLocalCollab] Peer disconnected: ${peerId}`);
					this._clearPeerRetryTimers(peerId);
					this.peers.delete(peerId);
					for (const [k, p] of Array.from(this.peers.entries())) {
						if (p.relayedVia === peerId) {
							this.peers.delete(k);
						}
					}
					if (this.onPeersChange) this.onPeersChange(this.getPeersList());
					if (this.onStatusChange) this.onStatusChange("connected", this.getPeerCount());
				});
			}

			// Listen for room level errors
			if (typeof this.room.onError === "function") {
				this.room.onError((err) => {
					console.warn("[KeepLocalCollab] Room status/warning:", err?.message || err);
				});
			}

			// Handle incoming sync messages (with deduped multi-hop forwarding for partial NAT meshes)
			syncAction.on((msg, peerId) => {
				if (this.isDestroyed || !msg) return;
				const peerEntry = peerId ? this.peers.get(peerId) : null;

				if (msg.type === "sync-step-1") {
					const peerSv = new Uint8Array(msg.sv);
					const missingUpdate = collabLib.Y.encodeStateAsUpdate(this.ydoc, peerSv);
					this._sendSync({ type: "sync-step-2", update: Array.from(missingUpdate) }, peerId);
					const mySv = collabLib.Y.encodeStateVector(this.ydoc);
					this._sendSync({ type: "sync-step-1-reply", sv: Array.from(mySv) }, peerId);
				} else if (msg.type === "sync-step-1-reply") {
					if (peerEntry) peerEntry.hasSynced = true;
					const peerSv = new Uint8Array(msg.sv);
					const missingUpdate = collabLib.Y.encodeStateAsUpdate(this.ydoc, peerSv);
					if (missingUpdate.length > 0) {
						this._sendSync({ type: "sync-step-2", update: Array.from(missingUpdate) }, peerId);
					}
				} else if (msg.type === "sync-step-2") {
					if (peerEntry) peerEntry.hasSynced = true;
					if (msg.update && msg.update.length > 0) {
						collabLib.Y.applyUpdate(this.ydoc, new Uint8Array(msg.update), "remote");
					}
					if (this.onSyncComplete) {
						this.onSyncComplete();
					}
				} else if (msg.type === "sync-update") {
					if (msg.msgId && this._recordSyncId(msg.msgId)) {
						return;
					}
					if (msg.update && msg.update.length > 0) {
						collabLib.Y.applyUpdate(this.ydoc, new Uint8Array(msg.update), "remote");
					}
					const ttl = typeof msg.ttl === "number" ? msg.ttl : 0;
					if (ttl > 1) {
						const connectedIds = this.getConnectedPeerIds();
						for (const otherId of connectedIds) {
							if (otherId && otherId !== peerId) {
								this._sendSync({ type: "sync-update", update: msg.update, msgId: msg.msgId, ttl: ttl - 1 }, otherId);
							}
						}
					}
				}
			});

			// Handle incoming awareness (direct + relayed gossip for multi-peer rooms)
			awarenessAction.on((data, peerId) => {
				if (this.isDestroyed || !data) return;
				const actualPeerId = peerId || data.peerId || "";
				if (!actualPeerId) return;
				if (this.selfPeerId && actualPeerId === this.selfPeerId) return;
				if (data.clientId && this.userMeta.clientId && data.clientId === this.userMeta.clientId) return;

				const prev = this.peers.get(actualPeerId);
				if (data.clientId) {
					this._dedupByClientId(data.clientId, actualPeerId);
				}

				const resolvedActiveFile = data.activeFile !== undefined
					? data.activeFile
					: (data.cursor?.fileId
						? { id: data.cursor.fileId, name: data.cursor.fileName || "" }
						: (prev?.activeFile || null));

				this.peers.set(actualPeerId, {
					peerId: actualPeerId,
					clientId: data.clientId || prev?.clientId || "",
					name: data.name || (prev?.hasAwareness ? prev.name : "Peer"),
					color: data.color || prev?.color || this._colorForPeer(actualPeerId),
					cursor: data.cursor !== undefined ? data.cursor : (prev?.cursor || null),
					activeFile: resolvedActiveFile,
					isHost: data.isHost !== undefined ? !!data.isHost : !!prev?.isHost,
					hasAwareness: true,
					hasSynced: prev?.hasSynced || false,
					relayedVia: null,
					lastSeen: Date.now()
				});

				// Merge indirect peers known to the sender (solves asymmetric NAT WebRTC visibility)
				if (Array.isArray(data.knownPeers)) {
					const now = Date.now();
					const reportedKeys = new Set();
					const directSet = new Set(this.getConnectedPeerIds());

					for (const kp of data.knownPeers) {
						if (!kp) continue;
						const kpPeerId = kp.peerId || (kp.clientId ? `relay_${kp.clientId}` : "");
						if (!kpPeerId || kpPeerId === actualPeerId) continue;
						if (this.selfPeerId && kpPeerId === this.selfPeerId) continue;
						if (kp.clientId && this.userMeta.clientId && kp.clientId === this.userMeta.clientId) continue;

						reportedKeys.add(kpPeerId);

						// Skip if we already have an active direct connection to this peer or clientId
						const existingDirect = this.peers.get(kpPeerId);
						if (existingDirect && !existingDirect.relayedVia && existingDirect.hasAwareness) {
							continue;
						}
						let hasDirectSameClient = false;
						if (kp.clientId) {
							for (const ep of this.peers.values()) {
								if (ep.clientId === kp.clientId && !ep.relayedVia && (directSet.size === 0 || directSet.has(ep.peerId))) {
									hasDirectSameClient = true;
									break;
								}
							}
						}
						if (hasDirectSameClient) continue;

						this.peers.set(kpPeerId, {
							peerId: kpPeerId,
							clientId: kp.clientId || "",
							name: kp.name || "Peer",
							color: kp.color || this._colorForPeer(kpPeerId),
							cursor: kp.isEditing ? { updatedAt: now, fileId: kp.activeFile?.id || "", fileName: kp.activeFile?.name || "" } : null,
							activeFile: kp.activeFile || null,
							isHost: !!kp.isHost,
							hasAwareness: true,
							hasSynced: true,
							relayedVia: actualPeerId,
							lastSeen: now - Math.min(12000, kp.ageMs || 0)
						});
					}

					// Remove stale peers previously relayed only via this sender
					for (const [k, existing] of Array.from(this.peers.entries())) {
						if (existing.relayedVia === actualPeerId && !reportedKeys.has(k)) {
							this.peers.delete(k);
						}
					}
				}

				if (data.requestAwareness) {
					this._sendAwareness(this._buildAwarenessPayload({ requestAwareness: false }), actualPeerId);
				}

				if (this.onPeersChange) this.onPeersChange(this.getPeersList());
			});

			// Broadcast local doc mutations to peers with msgId for safe multi-hop relay
			this._docUpdateHandler = (update, origin) => {
				if (origin !== "remote" && !this.isDestroyed) {
					const msgId = `${this.userMeta.clientId || this.selfPeerId || "local"}:${++this._syncSeq}`;
					this._recordSyncId(msgId);
					this._sendSync({ type: "sync-update", update: Array.from(update), msgId, ttl: 3 });
				}
			};
			this.ydoc.on("update", this._docUpdateHandler);

			// Periodic heartbeat heals missed packets, detects already-connected peers, and prunes stale relays
			this._heartbeatTimer = setInterval(() => {
				if (this.isDestroyed) return;
				const connected = this.getConnectedPeerIds();
				let changed = false;
				for (const pid of connected) {
					if (!this.peers.has(pid)) {
						handlePeerConnected(pid);
						changed = true;
					}
				}
				const now = Date.now();
				for (const [k, p] of Array.from(this.peers.entries())) {
					if (p.relayedVia && (now - (p.lastSeen || 0) > 16000)) {
						this.peers.delete(k);
						changed = true;
					}
				}
				if (connected.length > 0) {
					this.broadcastAwareness();
				}
				if (changed && this.onPeersChange) {
					this.onPeersChange(this.getPeersList());
				}
			}, 4000);
			if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === "function") {
				this._heartbeatTimer.unref();
			}

			// Initial status notification
			if (this.onStatusChange) this.onStatusChange("connecting", 0);
		}

		broadcastAwareness(extra = {}, targetPeerId = undefined) {
			if (this.isDestroyed || !this._sendAwareness) return;
			this._sendAwareness(this._buildAwarenessPayload(extra), targetPeerId);
		}

		getPeerCount() {
			if (this.isDestroyed) return 0;
			const directCount = this.getConnectedPeerIds().length;
			return Math.max(directCount, this.peers.size);
		}

		getPeersList() {
			return Array.from(this.peers.values());
		}

		destroy() {
			this.isDestroyed = true;
			if (this._heartbeatTimer) {
				clearInterval(this._heartbeatTimer);
				this._heartbeatTimer = null;
			}
			for (const timers of this._peerRetryTimers.values()) {
				timers.forEach(t => clearTimeout(t));
			}
			this._peerRetryTimers.clear();
			this._seenSyncIds.clear();
			if (this.ydoc && this._docUpdateHandler) {
				this.ydoc.off("update", this._docUpdateHandler);
			}
			if (this.room) {
				try {
					if (typeof this.room.leave === "function") {
						this.room.leave().catch(() => {});
					}
				} catch (_) { }
				this.room = null;
			}
			this.peers.clear();
			if (this.onStatusChange) this.onStatusChange("disconnected", 0);
			if (this.onPeersChange) this.onPeersChange([]);
		}
	}

	// ============================================================
	// COLLABORATION MANAGER (KeepLocal Integration)
	// ============================================================

	class KeepLocalCollabManager {
		constructor() {
			this.provider = null;
			this.ydoc = null;
			this.yText = null;
			this.activeRoomId = null;
			this.activeFileId = null;
			this.activeScope = "note"; // "note" | "workspace"
			this.activePassword = "";
			this.isHost = false;
			this.isApplyingRemote = false;
			this.activeStrategy = "torrent";

			// Local user profile
			this.userMeta = this._loadUserMeta();

			// Debounce timers
			this._saveDebounceTimer = null;
			this._remoteApplyCooldownTimer = null;
			this._cursorTrackingInitialized = false;
			this._modalEventsBound = false;
			this._targetContextActive = false;
			this._lastLocalCursor = null;
			this._nameSaveTimer = null;
			this._nameSavedHintTimer = null;
			this._pendingMetaReconcile = false;
			this._joinNameHint = "";
			this._joinTimeoutTimer = null;
			this._joinDocListener = null;

			this._initCursorTracking();
			this._bindModalEvents();
		}

		_getTabClientId() {
			if (this._tabClientId) return this._tabClientId;
			try {
				if (typeof sessionStorage !== "undefined") {
					const existing = sessionStorage.getItem("keeplocal_collab_client_id");
					if (existing) {
						this._tabClientId = existing;
						return existing;
					}
					const fresh = "cli_" + Math.random().toString(36).slice(2, 10) + "_" + Date.now().toString(36);
					sessionStorage.setItem("keeplocal_collab_client_id", fresh);
					this._tabClientId = fresh;
					return fresh;
				}
			} catch (_) { }
			this._tabClientId = "cli_" + Math.random().toString(36).slice(2, 10);
			return this._tabClientId;
		}

		_loadUserMeta() {
			let saved = null;
			try {
				const raw = localStorage.getItem("keeplocal_collab_user");
				if (raw) saved = JSON.parse(raw);
			} catch (_) { }

			const clientId = this._getTabClientId();
			if (saved && saved.name && saved.color) {
				return { ...saved, clientId };
			}

			const randomColor = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
			const randomNum = Math.floor(1000 + Math.random() * 9000);
			const defaultMeta = {
				name: `Writer #${randomNum}`,
				color: randomColor,
				clientId
			};
			this.saveUserMeta(defaultMeta);
			return defaultMeta;
		}

		saveUserMeta(meta) {
			const clientId = this._getTabClientId();
			this.userMeta = { ...this.userMeta, ...meta, clientId };
			try {
				const toPersist = { name: this.userMeta.name, color: this.userMeta.color };
				localStorage.setItem("keeplocal_collab_user", JSON.stringify(toPersist));
			} catch (_) { }
			if (this.isHost && this.ydoc && meta && typeof meta.name === "string" && meta.name.trim()) {
				try {
					const metaMap = this.ydoc.getMap("meta");
					if (metaMap.get("hostName") !== meta.name.trim()) {
						this.ydoc.transact(() => {
							metaMap.set("hostName", meta.name.trim());
						}, "local");
					}
				} catch (_) { }
			}
			if (this.provider) {
				this.provider.userMeta = { ...this.userMeta, isHost: this.isHost };
				this.provider.broadcastAwareness();
			}
			if (typeof document !== "undefined" && this.isActive()) {
				this._renderPeers(this.getPeersList());
				if (global.KeepLocalAPI?.refreshCollabPresenceUI) {
					global.KeepLocalAPI.refreshCollabPresenceUI();
				}
			}
		}

		setScope(scope) {
			this.activeScope = (scope === "workspace") ? "workspace" : "note";
			this._syncTargetPickerScopeUI();
		}

		getScope() {
			return this.activeScope;
		}

		isActive() {
			return !!(this.provider && this.activeRoomId);
		}

		getActiveRoomId() {
			return this.activeRoomId;
		}

		/**
		 * Start hosting a live collaboration session (Note or Entire Workspace)
		 */
		async startHostSession(roomId, password = "", strategy = "torrent", scope = "note", targetOptions = null) {
			const isLanIp = typeof window !== "undefined" && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1";
			const isSecure = (typeof window !== "undefined" && window.isSecureContext) || (typeof crypto !== "undefined" && !!crypto?.subtle);
			if (!isSecure && isLanIp) {
				const portStr = window.location.port ? `:${window.location.port}` : "";
				showCollabNotice(
					"Insecure Context Warning",
					`WebRTC encryption requires a Secure Context (localhost or HTTPS). Please open KeepLocal at http://localhost${portStr}.`
				);
			}

			const api = global.KeepLocalAPI;
			if (targetOptions && targetOptions.workspaceId) {
				if (targetOptions.workspaceId === "__new__") {
					if (api && typeof api.createWorkspaceNamed === "function") {
						await api.createWorkspaceNamed(targetOptions.newWorkspaceName || "Shared Workspace");
					} else if (api && typeof api.ensureActiveWorkspace === "function") {
						await api.ensureActiveWorkspace();
					}
				} else if (api && typeof api.openWorkspace === "function") {
					const curWs = api.getActiveWorkspace ? api.getActiveWorkspace() : null;
					const welcomeOpen = api.isWelcomeVisible ? api.isWelcomeVisible() : false;
					if (!curWs || curWs.id !== targetOptions.workspaceId || welcomeOpen) {
						await api.openWorkspace(targetOptions.workspaceId);
					}
				}
			} else if (api && typeof api.ensureActiveWorkspace === "function") {
				await api.ensureActiveWorkspace();
			}

			this.leaveSession();

			this.activeRoomId = roomId.trim();
			this.activePassword = password || "";
			this.isHost = true;
			this.activeStrategy = strategy;
			this.activeScope = scope || "note";

			if (this.activeScope === "note" && targetOptions) {
				if (targetOptions.fileId && targetOptions.fileId !== "__new__" && typeof api?.openFileById === "function") {
					await api.openFileById(targetOptions.fileId);
				} else if (targetOptions.fileId === "__new__" && typeof api?.addFileWithContent === "function") {
					await api.addFileWithContent(targetOptions.newNoteName || "Shared_Notes.md", "");
				}
			}

			const collabLib = global.KeepLocalCollab;
			this.ydoc = new collabLib.Y.Doc();

			const restoredYDoc = targetOptions?.resumeYDoc ? this._restoreYDocState(this.activeRoomId) : false;

			const metaMap = this.ydoc.getMap("meta");
			if (this.activeScope === "workspace") {
				const activeWs = api?.getActiveWorkspace();
				const wsName = activeWs ? activeWs.name : "My Notes";
				const filesMap = this.ydoc.getMap("files");
				const currentFiles = api?.getFiles() || [];
				const file = api?.getActiveFile();
				this.activeFileId = (file && file.type === "file") ? file.id : null;
				if (this.activeFileId) {
					this.yText = this.ydoc.getText(`content_${this.activeFileId}`);
				}

				// Atomic bootstrap prevents joiners from receiving half-populated metadata
				this.ydoc.transact(() => {
					metaMap.set("scope", this.activeScope);
					metaMap.set("hostName", this.userMeta?.name || "Host");
					metaMap.set("ended", false);
					metaMap.set("workspaceName", wsName);
					if (!restoredYDoc) {
						this._seedWorkspaceFileTexts(currentFiles);
						filesMap.set("tree", JSON.stringify(this._serializeTreeMeta(currentFiles)));
					} else if (!filesMap.get("tree")) {
						filesMap.set("tree", JSON.stringify(this._serializeTreeMeta(currentFiles)));
					}
					if (file && file.type === "file") {
						metaMap.set("activeFileId", file.id);
						const initialContent = file.content || "";
						if (!restoredYDoc && this.yText && this.yText.length === 0 && initialContent.length > 0) {
							this.yText.insert(0, initialContent);
						}
					}
				}, "local");
			} else {
				// Note scope: sync single active document with real fileName
				let file = api?.getActiveFile();
				if (!file || file.type !== "file") {
					if (typeof api?.addFileWithContent === "function") {
						file = await api.addFileWithContent("Shared_Notes.md", "");
					}
				}
				this.activeFileId = file ? file.id : null;
				this.yText = this.ydoc.getText("content");
				const initialContent = file ? (file.content || "") : "";
				const realFileName = file ? file.name : "Shared_Notes.md";

				// Atomic bootstrap so `scope` and `fileName` always land in the same CRDT update
				this.ydoc.transact(() => {
					metaMap.set("scope", this.activeScope);
					metaMap.set("hostName", this.userMeta?.name || "Host");
					metaMap.set("ended", false);
					metaMap.set("fileName", realFileName);
					if (!restoredYDoc && this.yText.length === 0 && initialContent.length > 0) {
						this.yText.insert(0, initialContent);
					}
				}, "local");
			}

			this._setupProvider(password, strategy);
			this._bindYTextObserver();
			this._bindWorkspaceObserver();
			this._bindMetaObserver();
			this._bindYDocPersistence();
			this._updateUIState();
			this._updateUrlHash();
			this._saveSessionState(password);
			if (this.provider) {
				this.provider.broadcastAwareness(this._getAwarenessSnapshot({ clearCursor: true }));
			}
			if (api?.refreshCollabPresenceUI) api.refreshCollabPresenceUI();

			console.log(`[KeepLocalCollab] Host session started on room: ${roomId} (scope: ${this.activeScope})`);
			return true;
		}

		/**
		 * Join an existing live collaboration session (auto-discovers scope, workspace name, and real file names)
		 */
		async joinSession(roomId, password = "", strategy = "torrent", scope = "note", wsName = "", targetOptions = null) {
			if (!roomId || !roomId.trim()) return false;
			this.leaveSession();

			const cleanRoomId = roomId.trim();
			this.activeRoomId = cleanRoomId;
			this.activePassword = password || "";
			this.isHost = false;
			this.activeStrategy = strategy;
			this.activeScope = scope || "note";
			this._joinInitialized = false;
			this._pendingMetaReconcile = false;
			this._joinNameHint = (wsName && !wsName.startsWith("room-")) ? wsName : "";

			const collabLib = global.KeepLocalCollab;
			this.ydoc = new collabLib.Y.Doc();

			const restoredYDoc = targetOptions?.resumeYDoc ? this._restoreYDocState(cleanRoomId) : false;

			this._setupProvider(password, strategy);
			this._bindWorkspaceObserver();
			this._bindMetaObserver();
			this._bindYDocPersistence();
			this._updateUIState();

			const metaMap = this.ydoc.getMap("meta");
			const hasCompleteMeta = () => {
				const sc = metaMap.get("scope");
				if (!sc) return false;
				if (sc === "workspace") {
					const filesMap = this.ydoc?.getMap("files");
					return !!(filesMap && filesMap.get("tree"));
				}
				return !!metaMap.get("fileName");
			};

			const finalizeJoin = async (fromFallback = false) => {
				if (this._joinInitialized || !this.ydoc || this.activeRoomId !== cleanRoomId) return;
				this._joinInitialized = true;
				if (this._joinTimeoutTimer) {
					clearTimeout(this._joinTimeoutTimer);
					this._joinTimeoutTimer = null;
				}
				if (this._joinDocListener && this.ydoc) {
					try { this.ydoc.off("update", this._joinDocListener); } catch (_) { }
					this._joinDocListener = null;
				}

				const api = global.KeepLocalAPI;
				const discoveredScope = metaMap.get("scope") || this.activeScope || "note";
				const discoveredWsName = metaMap.get("workspaceName") || this._joinNameHint || "Shared Workspace";
				const hostName = metaMap.get("hostName") || "";
				this.activeScope = discoveredScope;
				this._pendingMetaReconcile = !hasCompleteMeta();

				if (discoveredScope === "workspace") {
					if (api && typeof api.ensureCollabWorkspace === "function") {
						await api.ensureCollabWorkspace(discoveredWsName, cleanRoomId, { hostName, scope: "workspace" });
					} else if (api && typeof api.ensureActiveWorkspace === "function") {
						await api.ensureActiveWorkspace();
					}

					const filesMap = this.ydoc.getMap("files");
					const treeJson = filesMap.get("tree");
					if (treeJson && api && typeof api.setFileTree === "function") {
						try {
							const metaTree = JSON.parse(treeJson);
							const hydrated = this._hydrateTreeFromYDoc(metaTree);
							await api.setFileTree(hydrated, {
								preferredFileId: metaMap.get("activeFileId"),
								autoSelectFirst: true,
								reloadActiveFile: true
							});
						} catch (_) { }
					}

					const activeFile = api?.getActiveFile ? api.getActiveFile() : null;
					if (activeFile && activeFile.type === "file") {
						this.activeFileId = activeFile.id;
						this.yText = this.ydoc.getText(`content_${activeFile.id}`);
					}
				} else {
					const initialTitle = metaMap.get("fileName") || this._joinNameHint || "Shared Note";
					if (api && typeof api.ensureCollabWorkspace === "function") {
						await api.ensureCollabWorkspace(initialTitle, `note_${cleanRoomId}`, { hostName, scope: "note" });
					} else if (api && typeof api.ensureActiveWorkspace === "function") {
						await api.ensureActiveWorkspace();
					}

					this.yText = this.ydoc.getText("content");
					const syncedContent = this.yText.toString();

					const allFiles = (typeof api?.getFiles === "function") ? api.getFiles() : [];
					const prevRealFile = allFiles.find(f => f.type === "file" && f.name !== "Shared_Note.md")
						|| allFiles.find(f => f.type === "file");
					const discoveredFileName = metaMap.get("fileName") || this._joinNameHint || prevRealFile?.name || "Shared_Note.md";

					if (api && typeof api.ensureCollabWorkspace === "function" && discoveredFileName !== initialTitle) {
						await api.ensureCollabWorkspace(discoveredFileName, `note_${cleanRoomId}`, { hostName, scope: "note" });
					}

					const existingFile = allFiles.find(f => f.type === "file" && f.name === discoveredFileName);

					let targetFile = null;
					if (existingFile) {
						// Do not wipe a previously joined file with blank content if Host hasn't synced yet
						if (!fromFallback || syncedContent.length > 0 || !this._pendingMetaReconcile) {
							existingFile.content = syncedContent;
						}
						if (typeof api?.openFileById === "function") {
							await api.openFileById(existingFile.id);
						}
						targetFile = existingFile;
					} else if (typeof api?.addFileWithContent === "function") {
						targetFile = await api.addFileWithContent(discoveredFileName, syncedContent);
					} else {
						targetFile = api?.getActiveFile();
					}

					this.activeFileId = targetFile?.id || null;
				}

				this._bindYTextObserver();
				this._updateUrlHash();
				this._saveSessionState(password);
				if (this.provider) {
					this.provider.broadcastAwareness(this._getAwarenessSnapshot({ clearCursor: true }));
					this._renderPeers(this.getPeersList());
				}
				if (api?.refreshCollabPresenceUI) api.refreshCollabPresenceUI();
				console.log(`[KeepLocalCollab] Joined session on room: ${cleanRoomId} (scope: ${this.activeScope})`);
			};

			if (restoredYDoc && hasCompleteMeta()) {
				await finalizeJoin(false);
			} else {
				const onBootstrapUpdate = () => {
					if (hasCompleteMeta() && !this._joinInitialized && this.activeRoomId === cleanRoomId) {
						finalizeJoin(false);
					}
				};
				this._joinDocListener = onBootstrapUpdate;
				this.ydoc.on("update", onBootstrapUpdate);
				// Fallback if peer takes longer or room is empty (late metadata auto-reconciles on arrival)
				this._joinTimeoutTimer = setTimeout(() => {
					if (!this._joinInitialized && this.activeRoomId === cleanRoomId) {
						finalizeJoin(true);
					}
				}, 5000);
			}

			return true;
		}

		_serializeTreeMeta(nodes) {
			if (!Array.isArray(nodes)) return [];
			return nodes.map(n => {
				if (!n) return null;
				const copy = { id: n.id, name: n.name, type: n.type };
				if (n.type === "folder") {
					copy.isOpen = !!n.isOpen;
					copy.children = this._serializeTreeMeta(n.children || []);
				} else {
					if (n.isBinary) copy.isBinary = true;
					if (n.mimeType) copy.mimeType = n.mimeType;
				}
				return copy;
			}).filter(Boolean);
		}

		_seedWorkspaceFileTexts(nodes) {
			if (!this.ydoc || !Array.isArray(nodes)) return;
			for (const n of nodes) {
				if (!n) continue;
				if (n.type === "file" && !n.isBinary && typeof n.content === "string") {
					const yt = this.ydoc.getText(`content_${n.id}`);
					if (yt.length === 0 && n.content.length > 0) {
						this.ydoc.transact(() => {
							yt.insert(0, n.content);
						}, "local");
					}
				} else if (n.type === "folder" && Array.isArray(n.children)) {
					this._seedWorkspaceFileTexts(n.children);
				}
			}
		}

		_hydrateTreeFromYDoc(nodes) {
			if (!this.ydoc || !Array.isArray(nodes)) return [];
			const api = global.KeepLocalAPI;
			return nodes.map(n => {
				if (!n) return null;
				const copy = { ...n };
				if (copy.type === "folder") {
					copy.children = this._hydrateTreeFromYDoc(copy.children || []);
				} else if (!copy.isBinary) {
					const yt = this.ydoc.getText(`content_${copy.id}`);
					const ytStr = yt.toString();
					const localNode = api?.findNode ? api.findNode(copy.id) : null;
					copy.content = ytStr || (localNode && typeof localNode.content === "string" ? localNode.content : (copy.content || ""));
				}
				return copy;
			}).filter(Boolean);
		}

		/**
		 * Broadcast file/folder tree mutations (add, rename, move, delete) from either Host or Joiner
		 */
		syncFileTree(nodes) {
			if (!this.isActive() || !this.ydoc || this.activeScope !== "workspace") return;
			this._seedWorkspaceFileTexts(nodes);
			const filesMap = this.ydoc.getMap("files");
			const serialized = JSON.stringify(this._serializeTreeMeta(nodes));
			if (filesMap.get("tree") !== serialized) {
				this.ydoc.transact(() => {
					filesMap.set("tree", serialized);
				}, "local");
			}
		}

		/**
		 * Rebind active Y.Text when switching files in workspace scope
		 */
		bindActiveFile(fileId) {
			if (!this.isActive() || !this.ydoc || this.activeScope !== "workspace" || !fileId) return;
			const changed = this.activeFileId !== fileId;
			if (!changed && this.yText) return;
			this.activeFileId = fileId;
			this._lastLocalCursor = null;
			this.yText = this.ydoc.getText(`content_${fileId}`);
			this._bindYTextObserver();
			const api = global.KeepLocalAPI;
			const f = api?.findNode ? api.findNode(fileId) : null;
			if (f && f.type === "file" && !f.isBinary && this.yText.length === 0 && typeof f.content === "string" && f.content.length > 0) {
				this.ydoc.transact(() => {
					this.yText.insert(0, f.content);
				}, "local");
			}
			if (this.provider) {
				this.provider.broadcastAwareness(this._getAwarenessSnapshot({ clearCursor: true }));
				this._renderPeers(this.getPeersList());
				this._renderRemoteCursors(this.getPeersList());
			}
			if (api?.refreshCollabPresenceUI) api.refreshCollabPresenceUI();
		}

		_setupProvider(password, strategy) {
			this.provider = new KeepLocalTrysteroProvider(this.activeRoomId, this.ydoc, {
				strategy,
				password,
				userMeta: { ...this.userMeta, isHost: this.isHost },
				getAwarenessExtra: () => this._getAwarenessSnapshot(),
				onPeersChange: (peers) => {
					this._renderPeers(peers);
					this._renderRemoteCursors(peers);
					if (global.KeepLocalAPI?.refreshCollabPresenceUI) {
						global.KeepLocalAPI.refreshCollabPresenceUI();
					}
				},
				onStatusChange: (status, detail) => this._renderStatus(status, detail),
				onSyncComplete: () => {
					console.log("[KeepLocalCollab] Initial sync completed.");
				}
			});
		}

		_getAwarenessSnapshot(opts = {}) {
			const api = global.KeepLocalAPI;
			const byId = (this.activeFileId && api?.findNode) ? api.findNode(this.activeFileId) : null;
			const f = (byId && byId.type === "file") ? byId : (api?.getActiveFile ? api.getActiveFile() : null);
			const snap = {
				activeFile: (f && f.type === "file") ? { id: f.id, name: f.name } : null
			};
			if (opts.clearCursor) {
				snap.cursor = null;
			} else if (this._lastLocalCursor) {
				snap.cursor = this._lastLocalCursor;
			}
			return snap;
		}

		getPeersList() {
			return this.provider ? this.provider.getPeersList() : [];
		}

		getPeersForFile(fileId, fileName = "") {
			if (!this.isActive() || !this.provider) return [];
			const peers = this.provider.getPeersList();
			return peers.filter(p => {
				const pFileId = p.activeFile?.id || p.cursor?.fileId || "";
				const pFileName = p.activeFile?.name || p.cursor?.fileName || "";
				if (fileId && pFileId) return pFileId === fileId;
				if (fileName && pFileName) return pFileName === fileName;
				return false;
			});
		}

		_bindYTextObserver() {
			if (!this.yText) return;
			if (this._boundYText && this._yTextObserverFn) {
				try { this._boundYText.unobserve(this._yTextObserverFn); } catch (_) { }
			}
			this._boundYText = this.yText;
			this._yTextObserverFn = (event, transaction) => {
				if (transaction.origin === "local" || this.isApplyingRemote) {
					return;
				}
				this._applyRemoteUpdate(event);
			};
			this.yText.observe(this._yTextObserverFn);
		}

		_bindWorkspaceObserver() {
			if (!this.ydoc) return;
			const filesMap = this.ydoc.getMap("files");
			filesMap.observe((event, transaction) => {
				if (transaction?.origin === "local") return;
				if (!this.isHost && this._pendingMetaReconcile) {
					this._reconcileLateJoinMeta();
				}
				if (this.activeScope !== "workspace") return;
				const treeJson = filesMap.get("tree");
				if (!treeJson) return;
				try {
					const remoteTree = JSON.parse(treeJson);
					const api = global.KeepLocalAPI;
					if (api && typeof api.setFileTree === "function") {
						const hydrated = this._hydrateTreeFromYDoc(remoteTree);
						const metaMap = this.ydoc.getMap("meta");
						const hadActiveFile = !!(api.getActiveFile && api.getActiveFile());
						api.setFileTree(hydrated, {
							preferredFileId: metaMap.get("activeFileId"),
							autoSelectFirst: !hadActiveFile,
							reloadActiveFile: !hadActiveFile
						});
					}
				} catch (_) { }
			});
		}

		async _reconcileLateJoinMeta() {
			if (!this.ydoc || this.isHost || !this._pendingMetaReconcile || !this._joinInitialized) return;
			const metaMap = this.ydoc.getMap("meta");
			const realScope = metaMap.get("scope");
			if (!realScope) return;

			const api = global.KeepLocalAPI;
			const hostName = metaMap.get("hostName") || "";

			if (realScope === "workspace") {
				const treeJson = this.ydoc.getMap("files").get("tree");
				if (!treeJson) return;
				this._pendingMetaReconcile = false;
				this.activeScope = "workspace";
				const wsName = metaMap.get("workspaceName") || this._joinNameHint || "Shared Workspace";
				if (api?.ensureCollabWorkspace) {
					await api.ensureCollabWorkspace(wsName, this.activeRoomId, { hostName, scope: "workspace" });
				}
				try {
					const metaTree = JSON.parse(treeJson);
					const hydrated = this._hydrateTreeFromYDoc(metaTree);
					if (api?.setFileTree) {
						await api.setFileTree(hydrated, {
							preferredFileId: metaMap.get("activeFileId"),
							autoSelectFirst: true,
							reloadActiveFile: true
						});
					}
					const activeFile = api?.getActiveFile ? api.getActiveFile() : null;
					if (activeFile && activeFile.type === "file") {
						this.activeFileId = activeFile.id;
						this.yText = this.ydoc.getText(`content_${activeFile.id}`);
					}
				} catch (_) { }
			} else {
				const realFileName = metaMap.get("fileName");
				if (!realFileName) return;
				this._pendingMetaReconcile = false;
				this.activeScope = "note";
				this.yText = this.ydoc.getText("content");
				const syncedContent = this.yText.toString();
				if (api && typeof api.reconcileCollabFile === "function") {
					this.activeFileId = await api.reconcileCollabFile(this.activeFileId, realFileName, syncedContent, {
						roomId: `note_${this.activeRoomId}`,
						hostName
					});
				}
			}

			this._bindYTextObserver();
			this._updateUrlHash();
			this._saveSessionState(this.activePassword);
			if (this.provider) {
				this.provider.broadcastAwareness(this._getAwarenessSnapshot({ clearCursor: true }));
				this._renderPeers(this.getPeersList());
			}
			if (api?.refreshCollabPresenceUI) api.refreshCollabPresenceUI();
		}

		_bindMetaObserver() {
			if (!this.ydoc) return;
			const metaMap = this.ydoc.getMap("meta");
			metaMap.observe((event, transaction) => {
				if (transaction?.origin === "local") return;
				if (!this.isHost && this._pendingMetaReconcile) {
					this._reconcileLateJoinMeta();
				}
				if (!this.isHost && event?.keysChanged?.has("hostName")) {
					const hostName = metaMap.get("hostName") || "";
					if (hostName && global.KeepLocalAPI?.updateCollabHostName) {
						global.KeepLocalAPI.updateCollabHostName(hostName);
					}
				}
				if (!this.isHost && metaMap.get("ended") === true && !this._endedNotified) {
					this._endedNotified = true;
					const statusBadge = typeof document !== "undefined" ? document.getElementById("collabStatusBadge") : null;
					if (statusBadge) {
						statusBadge.textContent = "Host ended session";
						statusBadge.style.color = "var(--danger)";
					}
					showCollabNotice("Session Ended", "The host has stopped sharing this session.");
				}
			});
		}

		/**
		 * Called by local editor (textarea input or Editor.js debounced save)
		 */
		handleLocalInput(newContent) {
			if (!this.isActive() || this.isApplyingRemote || !this.yText) return;
			if (this.yText.toString() === newContent) return;

			syncStringToYText(this.yText, newContent);
		}

		/**
		 * Apply incoming remote CRDT update to the current KeepLocal editor view & file
		 */
		async _applyRemoteUpdate(event) {
			const api = global.KeepLocalAPI;
			if (!api || !this.yText) return;

			// Cooldown guard to prevent Editor.js debounced onChange from re-diffing programmatic renders
			this.isApplyingRemote = true;
			clearTimeout(this._remoteApplyCooldownTimer);

			try {
				const remoteContent = this.yText.toString();
				const targetFile = api.findNode(this.activeFileId) || api.getActiveFile();
				if (targetFile && targetFile.type === "file") {
					targetFile.content = remoteContent;
				}

				const editorMode = api.getEditorMode ? api.getEditorMode() : "block";
				const textarea = api.getEditorTextarea ? api.getEditorTextarea() : document.getElementById("editor");
				const editorInstance = api.getEditorInstance ? api.getEditorInstance() : window.editorInstance;

				if (editorMode === "plain" && textarea) {
					const oldPos = textarea.selectionStart;
					const newPos = adjustCursorPosition(oldPos, event ? event.delta : []);

					if (textarea.value !== remoteContent) {
						textarea.value = remoteContent;
						textarea.setSelectionRange(newPos, newPos);
						if (typeof api.updateLineNumbers === "function") api.updateLineNumbers();
						if (typeof api.updateCodeHighlighting === "function") api.updateCodeHighlighting();
					}
				} else if (editorMode === "block" && editorInstance) {
					// Smooth surgical block patcher (ZERO FULL RE-RENDER FLICKER!)
					if (global.KeepLocalMarkdown && typeof global.KeepLocalMarkdown.textToBlocks === "function") {
						const newBlocks = global.KeepLocalMarkdown.textToBlocks(remoteContent);
						await this._patchEditorJsBlocks(editorInstance, newBlocks);
					}
				} else {
					if (typeof api.loadFile === "function") {
						await api.loadFile();
					}
				}

				// Debounced local persistence to IndexedDB & physical disk
				clearTimeout(this._saveDebounceTimer);
				this._saveDebounceTimer = setTimeout(() => {
					if (typeof api.persistCurrent === "function") api.persistCurrent();
					if (typeof api.syncWorkspace === "function") api.syncWorkspace(false);
				}, 500);
			} finally {
				// Keep guard active for 450ms so all Editor.js microtasks and onChange settle without echo
				this._remoteApplyCooldownTimer = setTimeout(() => {
					this.isApplyingRemote = false;
				}, 450);
			}
		}

		/**
		 * Surgically patches Editor.js DOM in place without calling render() on every keystroke.
		 * Prevents text from disappearing, reloading, or flickering.
		 */
		async _patchEditorJsBlocks(editorInstance, newBlocks) {
			if (!editorInstance || !Array.isArray(newBlocks)) return;
			try {
				await editorInstance.isReady;
			} catch (_) {
				return;
			}

			const domBlocks = document.querySelectorAll("#editorjs .ce-block");

			// If block count is identical, update block text in place without destroying DOM elements!
			if (domBlocks.length === newBlocks.length && domBlocks.length > 0) {
				for (let i = 0; i < newBlocks.length; i++) {
					const blockEl = domBlocks[i];
					const newBlock = newBlocks[i];
					const editable = blockEl.querySelector('[contenteditable="true"]');
					const codeArea = blockEl.querySelector(".ce-code__textarea");

					if (editable) {
						if (newBlock.data?.tight) blockEl.dataset.tight = "1";
						else delete blockEl.dataset.tight;
						const newText = newBlock.data?.text || "";
						const currentText = editable.innerHTML;
						const isBothEmpty = (newText === "" && (currentText === "<br>" || currentText === "<br/>"));
						if (currentText !== newText && !isBothEmpty) {
							const isUserEditing = document.activeElement && blockEl.contains(document.activeElement);
							if (!isUserEditing) {
								editable.innerHTML = newText;
							} else {
								// Local user is typing in this block: preserve caret position
								const savedOffset = this._getCaretCharOffset(editable);
								editable.innerHTML = newText;
								this._setCaretCharOffset(editable, savedOffset);
							}
						}
					} else if (codeArea) {
						const newCode = newBlock.data?.code || "";
						if (codeArea.value !== newCode) {
							codeArea.value = newCode;
						}
					}
				}
				// Re-position collaborator cursors after in-place text update
				if (this.provider) {
					this._renderRemoteCursors(this.provider.getPeersList());
				}
				return;
			}

			// Block count changed (Enter pressed or block deleted): render structural change while preserving local focus/caret
			try {
				let savedBlockIdx = -1;
				let savedCharOffset = 0;
				const activeEl = document.activeElement;
				const activeBlock = activeEl && activeEl.closest ? activeEl.closest("#editorjs .ce-block") : null;
				if (activeBlock) {
					const allB = Array.from(domBlocks);
					savedBlockIdx = allB.indexOf(activeBlock);
					const editable = activeBlock.querySelector('[contenteditable="true"]') || activeBlock;
					savedCharOffset = this._getCaretCharOffset(editable);
				}

				await editorInstance.render({ blocks: newBlocks });
				if (global.KeepLocalAPI?.applyBlockTightFlags) {
					global.KeepLocalAPI.applyBlockTightFlags(newBlocks);
				}

				if (savedBlockIdx >= 0) {
					const updatedBlocks = document.querySelectorAll("#editorjs .ce-block");
					const targetBlock = updatedBlocks[Math.min(savedBlockIdx, updatedBlocks.length - 1)];
					const editable = targetBlock?.querySelector('[contenteditable="true"]');
					if (editable) {
						editable.focus();
						this._setCaretCharOffset(editable, savedCharOffset);
					}
				}

				if (this.provider) {
					setTimeout(() => {
						this._renderRemoteCursors(this.provider.getPeersList());
					}, 50);
				}
			} catch (err) {
				console.warn("[KeepLocalCollab] EditorJS render error:", err);
			}
		}

		// ============================================================
		// LIVE CURSORS & HIGHLIGHTS
		// ============================================================

		_getCaretCharOffset(element) {
			let caretOffset = 0;
			if (!element) return 0;
			const doc = element.ownerDocument || element.document || document;
			const win = doc.defaultView || window;
			const sel = win.getSelection();
			if (sel && sel.rangeCount > 0) {
				try {
					const range = sel.getRangeAt(0);
					const preCaretRange = range.cloneRange();
					preCaretRange.selectNodeContents(element);
					preCaretRange.setEnd(range.startContainer, range.startOffset);
					caretOffset = preCaretRange.toString().length;
				} catch (_) { }
			}
			return caretOffset;
		}

		_createCharSpanRange(element, startChar, endChar) {
			if (!element) return null;
			let currentOffset = 0;
			const range = document.createRange();
			let startSet = false;
			let endSet = false;

			function traverse(node) {
				if (endSet) return;
				if (node.nodeType === Node.TEXT_NODE) {
					const len = node.nodeValue.length;
					if (!startSet && currentOffset + len >= startChar) {
						range.setStart(node, Math.max(0, startChar - currentOffset));
						startSet = true;
					}
					if (startSet && currentOffset + len >= endChar) {
						range.setEnd(node, Math.min(len, endChar - currentOffset));
						endSet = true;
						return;
					}
					currentOffset += len;
				} else {
					for (let i = 0; i < node.childNodes.length; i++) {
						traverse(node.childNodes[i]);
						if (endSet) return;
					}
				}
			}

			traverse(element);
			return (startSet && endSet) ? range : null;
		}

		_createRangeAtOffset(element, targetOffset) {
			if (!element) return null;
			let currentOffset = 0;
			let found = false;
			const range = document.createRange();

			function traverse(node) {
				if (found) return;
				if (node.nodeType === Node.TEXT_NODE) {
					const len = node.nodeValue.length;
					if (currentOffset + len >= targetOffset) {
						const offsetInNode = Math.min(len, Math.max(0, targetOffset - currentOffset));
						range.setStart(node, offsetInNode);
						range.setEnd(node, offsetInNode);
						found = true;
						return;
					}
					currentOffset += len;
				} else {
					for (let i = 0; i < node.childNodes.length; i++) {
						traverse(node.childNodes[i]);
						if (found) return;
					}
				}
			}

			traverse(element);

			if (!found) {
				try {
					range.selectNodeContents(element);
					range.collapse(false);
				} catch (_) {
					return null;
				}
			}
			return range;
		}

		_getCaretCoordinates(editable, targetOffset, overlayRect) {
			if (!editable || !overlayRect) return { x: 0, y: 0, h: 22 };
			const totalText = editable.textContent || "";
			const totalLen = totalText.length;
			const editRect = editable.getBoundingClientRect();
			const cs = window.getComputedStyle(editable);
			const defaultHeight = Math.max(18, parseInt(cs.lineHeight || cs.fontSize || "22", 10) || 22);

			// If block has no text:
			if (totalLen === 0) {
				return {
					x: editRect.left - overlayRect.left,
					y: editRect.top - overlayRect.top + 2,
					h: defaultHeight
				};
			}

			// If targetOffset > 0, measure the glyph immediately preceding the caret
			if (targetOffset > 0) {
				const charIndex = Math.min(targetOffset - 1, totalLen - 1);
				const range = this._createCharSpanRange(editable, charIndex, charIndex + 1);
				if (range) {
					const rect = range.getBoundingClientRect();
					if (rect && (rect.width > 0 || rect.height > 0)) {
						return {
							x: rect.right - overlayRect.left,
							y: rect.top - overlayRect.top,
							h: Math.max(16, rect.height)
						};
					}
				}
			}

			// Fallback: measure the first character
			const firstRange = this._createCharSpanRange(editable, 0, 1);
			if (firstRange) {
				const rect = firstRange.getBoundingClientRect();
				if (rect && (rect.width > 0 || rect.height > 0)) {
					return {
						x: rect.left - overlayRect.left,
						y: rect.top - overlayRect.top,
						h: Math.max(16, rect.height)
					};
				}
			}

			return {
				x: editRect.left - overlayRect.left,
				y: editRect.top - overlayRect.top + 2,
				h: defaultHeight
			};
		}

		_blockToPlainOffset(blockIndex, charOffset) {
			if (typeof document === "undefined") return charOffset;
			const allBlocks = document.querySelectorAll("#editorjs .ce-block");
			let offset = 0;
			for (let i = 0; i < blockIndex && i < allBlocks.length; i++) {
				const b = allBlocks[i];
				const text = b.textContent || "";
				offset += text.length + 2; // account for paragraph \n\n
			}
			return offset + charOffset;
		}

		_plainToBlockOffset(plainOffset) {
			if (typeof document === "undefined") return { blockIndex: 0, charOffset: plainOffset };
			const allBlocks = document.querySelectorAll("#editorjs .ce-block");
			if (allBlocks.length === 0) return { blockIndex: 0, charOffset: 0 };
			let accumulated = 0;
			for (let i = 0; i < allBlocks.length; i++) {
				const b = allBlocks[i];
				const len = (b.textContent || "").length;
				if (accumulated + len >= plainOffset) {
					return {
						blockIndex: i,
						charOffset: Math.max(0, plainOffset - accumulated)
					};
				}
				accumulated += len + 2; // account for \n\n
			}
			return {
				blockIndex: Math.max(0, allBlocks.length - 1),
				charOffset: (allBlocks[allBlocks.length - 1].textContent || "").length
			};
		}

		_setCaretCharOffset(element, targetOffset) {
			const range = this._createRangeAtOffset(element, targetOffset);
			if (range) {
				const sel = window.getSelection();
				if (sel) {
					sel.removeAllRanges();
					sel.addRange(range);
				}
			}
		}

		_initCursorTracking() {
			if (typeof document === "undefined" || this._cursorTrackingInitialized) return;
			this._cursorTrackingInitialized = true;

			let throttleTimer = null;
			const handleSelection = () => {
				if (!this.isActive() || !this.provider) return;
				if (throttleTimer) return;
				throttleTimer = setTimeout(() => {
					throttleTimer = null;
					this._captureAndBroadcastCursor();
				}, 40);
			};

			document.addEventListener("selectionchange", handleSelection);
			document.addEventListener("keyup", handleSelection);
			document.addEventListener("mouseup", handleSelection);
			document.addEventListener("input", handleSelection);
			window.addEventListener("focus", handleSelection);

			// Synchronize cursor overlay with editor scrolling & window resizing
			const editorWrapper = document.getElementById("editorjs");
			if (editorWrapper) {
				editorWrapper.addEventListener("scroll", () => {
					if (this.isActive() && this.provider) {
						this._renderRemoteCursors(this.provider.getPeersList());
					}
				});
			}

			const editorTextarea = document.getElementById("editor");
			if (editorTextarea) {
				editorTextarea.addEventListener("scroll", () => {
					if (this.isActive() && this.provider) {
						this._renderRemoteCursors(this.provider.getPeersList());
					}
				});
			}

			if (typeof ResizeObserver !== "undefined") {
				const container = document.querySelector(".editor-container");
				if (container) {
					new ResizeObserver(() => {
						if (this.isActive() && this.provider) {
							this._renderRemoteCursors(this.provider.getPeersList());
						}
					}).observe(container);
				}
			}

			window.addEventListener("resize", () => {
				if (this.isActive() && this.provider) {
					this._renderRemoteCursors(this.provider.getPeersList());
				}
			});
		}

		_captureAndBroadcastCursor() {
			if (!this.isActive() || !this.provider) return;
			const api = global.KeepLocalAPI;
			if (!api) return;

			const editorMode = api.getEditorMode ? api.getEditorMode() : "block";
			const activeFile = api.getActiveFile ? api.getActiveFile() : null;

			if (editorMode === "plain") {
				const textarea = api.getEditorTextarea ? api.getEditorTextarea() : document.getElementById("editor");
				if (!textarea || document.activeElement !== textarea) return;

				const selStart = textarea.selectionStart;
				const selEnd = textarea.selectionEnd;

				const cursorPayload = {
					mode: "plain",
					charOffset: selStart,
					selLength: Math.max(0, selEnd - selStart),
					fileId: activeFile ? activeFile.id : "",
					fileName: activeFile ? activeFile.name : "",
					updatedAt: Date.now()
				};
				this._lastLocalCursor = cursorPayload;
				this.provider.broadcastAwareness({
					cursor: cursorPayload,
					activeFile: activeFile ? { id: activeFile.id, name: activeFile.name } : null
				});
			} else {
				// Block Mode (Editor.js)
				const sel = window.getSelection();
				if (!sel || sel.rangeCount === 0) return;
				const editorEl = document.getElementById("editorjs");
				if (!editorEl || !editorEl.contains(sel.anchorNode)) return;

				const activeBlock = (sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode.closest(".ce-block") : sel.anchorNode.parentElement?.closest(".ce-block")) : null)
					|| document.activeElement?.closest(".ce-block");
				if (!activeBlock) return;

				const allBlocks = Array.from(document.querySelectorAll("#editorjs .ce-block"));
				const blockIndex = allBlocks.indexOf(activeBlock);
				const editable = activeBlock.querySelector('[contenteditable="true"]') || activeBlock;
				const charOffset = this._getCaretCharOffset(editable);

				const selLength = sel.isCollapsed ? 0 : (sel.toString() ? sel.toString().length : 0);

				const cursorPayload = {
					mode: "block",
					blockIndex: blockIndex >= 0 ? blockIndex : 0,
					charOffset,
					selLength,
					fileId: activeFile ? activeFile.id : "",
					fileName: activeFile ? activeFile.name : "",
					updatedAt: Date.now()
				};
				this._lastLocalCursor = cursorPayload;
				this.provider.broadcastAwareness({
					cursor: cursorPayload,
					activeFile: activeFile ? { id: activeFile.id, name: activeFile.name } : null
				});
			}
		}

		_renderRemoteCursors(peers) {
			const api = global.KeepLocalAPI;
			const overlay = document.getElementById("collabCursorOverlay");
			if (!overlay) return;

			overlay.innerHTML = "";
			const editorMode = api?.getEditorMode ? api.getEditorMode() : "block";
			const activeFile = api?.getActiveFile ? api.getActiveFile() : null;

			document.querySelectorAll(".ce-block.collab-peer-active").forEach(el => {
				el.classList.remove("collab-peer-active");
				el.style.removeProperty("--peer-color");
			});

			const now = Date.now();
			const overlayRect = overlay.getBoundingClientRect();

			for (const peer of peers) {
				const cur = peer.cursor;
				// Filter stale cursors (> 45s) and relayed peers lacking exact caret coordinates
				if (!cur || !cur.mode || (now - (cur.updatedAt || 0) > 45000)) continue;

				// In workspace mode, ensure peer is on the same file
				if (this.activeScope === "workspace" && activeFile) {
					if (cur.fileId && cur.fileId !== activeFile.id) continue;
					if (!cur.fileId && cur.fileName && cur.fileName !== activeFile.name) continue;
				}

				if (editorMode === "block") {
					const allBlocks = document.querySelectorAll("#editorjs .ce-block");
					if (allBlocks.length === 0) continue;

					let blockIdx = cur.blockIndex || 0;
					let charOff = cur.charOffset || 0;

					if (cur.mode === "plain") {
						const mapped = this._plainToBlockOffset(cur.charOffset || 0);
						blockIdx = mapped.blockIndex;
						charOff = mapped.charOffset;
					}

					const targetIdx = Math.min(Math.max(0, blockIdx), allBlocks.length - 1);
					const targetBlock = allBlocks[targetIdx];
					if (!targetBlock) continue;

					targetBlock.classList.add("collab-peer-active");
					targetBlock.style.setProperty("--peer-color", peer.color);

					const editable = targetBlock.querySelector('[contenteditable="true"]') || targetBlock;
					const coords = this._getCaretCoordinates(editable, charOff, overlayRect);

					// Render selection highlight if any
					if (cur.selLength > 0) {
						const selStart = charOff;
						const selEnd = charOff + cur.selLength;
						const selRange = this._createCharSpanRange(editable, selStart, selEnd);
						if (selRange) {
							const rects = selRange.getClientRects();
							for (let i = 0; i < rects.length; i++) {
								const r = rects[i];
								if (r.width > 0 && r.height > 0) {
									const selBox = document.createElement("div");
									selBox.className = "collab-remote-selection";
									selBox.style.left = `${r.left - overlayRect.left}px`;
									selBox.style.top = `${r.top - overlayRect.top}px`;
									selBox.style.width = `${r.width}px`;
									selBox.style.height = `${r.height}px`;
									selBox.style.setProperty("--peer-color-translucent", hexToRgba(peer.color, 0.28));
									overlay.appendChild(selBox);
								}
							}
						}
					}

					this._renderCaretElement(overlay, coords.x, coords.y, coords.h, peer);

				} else if (editorMode === "plain") {
					const textarea = api?.getEditorTextarea ? api.getEditorTextarea() : document.getElementById("editor");
					if (!textarea) continue;

					let plainCharOff = cur.charOffset || 0;
					if (cur.mode === "block") {
						plainCharOff = this._blockToPlainOffset(cur.blockIndex || 0, cur.charOffset || 0);
					}

					const coords = getTextareaCaretCoordinates(textarea, plainCharOff);
					const taRect = textarea.getBoundingClientRect();
					const x = (taRect.left - overlayRect.left) + coords.left - textarea.scrollLeft;
					const y = (taRect.top - overlayRect.top) + coords.top - textarea.scrollTop;
					const h = coords.height || 20;

					this._renderCaretElement(overlay, x, y, h, peer);
				}
			}
		}

		_renderCaretElement(overlay, x, y, h, peer) {
			const caretEl = document.createElement("div");
			caretEl.className = "collab-remote-cursor";
			if (y < 26) {
				caretEl.classList.add("flag-down");
			}
			caretEl.style.left = `${x}px`;
			caretEl.style.top = `${y}px`;
			caretEl.style.height = `${h}px`;
			caretEl.style.setProperty("--peer-color", peer.color);

			const flagEl = document.createElement("div");
			flagEl.className = "collab-remote-flag";
			flagEl.style.setProperty("--peer-color", peer.color);

			const initial = (peer.name || "P").charAt(0).toUpperCase();
			flagEl.innerHTML = `<span class="collab-remote-avatar">${initial}</span><span>${peer.name || "Peer"}</span>`;

			caretEl.appendChild(flagEl);
			overlay.appendChild(caretEl);
		}

		/**
		 * Leave current collaboration room
		 */
		leaveSession() {
			const prevRoomId = this.activeRoomId;
			if (this.isHost && this.ydoc) {
				try {
					this.ydoc.getMap("meta").set("ended", true);
				} catch (_) { }
			}
			if (this._joinTimeoutTimer) {
				clearTimeout(this._joinTimeoutTimer);
				this._joinTimeoutTimer = null;
			}
			if (this._joinDocListener && this.ydoc) {
				try { this.ydoc.off("update", this._joinDocListener); } catch (_) { }
				this._joinDocListener = null;
			}
			if (this.provider) {
				this.provider.destroy();
				this.provider = null;
			}
			this.ydoc = null;
			this.yText = null;
			this._boundYText = null;
			this._yTextObserverFn = null;
			this._endedNotified = false;
			this._pendingMetaReconcile = false;
			this._joinNameHint = "";
			this.activeRoomId = null;
			this.activeFileId = null;
			this.activePassword = "";
			this._lastLocalCursor = null;
			this.isHost = false;

			const overlay = typeof document !== "undefined" ? document.getElementById("collabCursorOverlay") : null;
			if (overlay) overlay.innerHTML = "";

			if (typeof document !== "undefined") {
				document.querySelectorAll(".ce-block.collab-peer-active").forEach(el => {
					el.classList.remove("collab-peer-active");
					el.style.removeProperty("--peer-color");
				});
			}

			this._updateUIState();
			this._cleanUrlHash();
			this._clearSessionState(prevRoomId);
			if (global.KeepLocalAPI?.refreshCollabPresenceUI) {
				global.KeepLocalAPI.refreshCollabPresenceUI();
			}
			console.log("[KeepLocalCollab] Session closed.");
		}

		_bindYDocPersistence() {
			if (!this.ydoc || !this.activeRoomId || typeof sessionStorage === "undefined") return;
			const persist = () => {
				if (!this.ydoc || !this.activeRoomId) return;
				try {
					const collabLib = global.KeepLocalCollab;
					const bytes = collabLib.Y.encodeStateAsUpdate(this.ydoc);
					let binary = "";
					for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
					sessionStorage.setItem(`keeplocal_ydoc_${this.activeRoomId}`, btoa(binary));
				} catch (_) { }
			};
			persist();
			this.ydoc.on("update", persist);
		}

		_restoreYDocState(roomId) {
			if (!this.ydoc || !roomId || typeof sessionStorage === "undefined") return false;
			try {
				const raw = sessionStorage.getItem(`keeplocal_ydoc_${roomId}`);
				if (!raw) return false;
				const binary = atob(raw);
				const bytes = new Uint8Array(binary.length);
				for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
				const collabLib = global.KeepLocalCollab;
				collabLib.Y.applyUpdate(this.ydoc, bytes, "local");
				return true;
			} catch (_) {
				return false;
			}
		}

		_saveSessionState(password = "") {
			if (typeof sessionStorage === "undefined" || !this.activeRoomId) return;
			try {
				const api = global.KeepLocalAPI;
				const activeWs = api?.getActiveWorkspace ? api.getActiveWorkspace() : null;
				sessionStorage.setItem("keeplocal_collab_session", JSON.stringify({
					roomId: this.activeRoomId,
					scope: this.activeScope,
					isHost: !!this.isHost,
					strategy: this.activeStrategy || "torrent",
					password: password || "",
					workspaceId: activeWs?.id || null,
					fileId: this.activeFileId || null,
					wsName: activeWs?.name || ""
				}));
			} catch (_) { }
		}

		_clearSessionState(roomId = null) {
			if (typeof sessionStorage === "undefined") return;
			try {
				sessionStorage.removeItem("keeplocal_collab_session");
				if (roomId) sessionStorage.removeItem(`keeplocal_ydoc_${roomId}`);
			} catch (_) { }
		}

		// ============================================================
		// UI & PRESENCE INTEGRATION
		// ============================================================

		_updateUIState() {
			const badge = document.getElementById("collabActiveBadge");
			const statusBadge = document.getElementById("collabStatusBadge");
			const collabBtn = document.getElementById("collabBtn");

			if (this.isActive()) {
				if (badge) badge.classList.remove("hidden");
				if (statusBadge) {
					statusBadge.classList.remove("hidden");
					statusBadge.textContent = `P2P: 0 peers`;
				}
				if (collabBtn) collabBtn.classList.add("active");
			} else {
				if (badge) badge.classList.add("hidden");
				if (statusBadge) statusBadge.classList.add("hidden");
				if (collabBtn) collabBtn.classList.remove("active");
			}
		}

		_renderStatus(status, detail) {
			const statusBadge = document.getElementById("collabStatusBadge");
			const peerCountSpan = document.getElementById("collabPeerCount");

			if (!statusBadge || !this.isActive()) return;

			if (status === "connecting") {
				statusBadge.textContent = "Connecting P2P…";
				statusBadge.style.color = "var(--text-muted)";
			} else if (status === "connected") {
				const count = typeof detail === "number" ? detail : this.provider?.getPeerCount() || 0;
				statusBadge.textContent = `P2P: ${count} peer${count === 1 ? "" : "s"}`;
				statusBadge.style.color = count > 0 ? "var(--accent-color)" : "var(--text-muted)";
				if (peerCountSpan) {
					peerCountSpan.textContent = `${count + 1} online`;
				}
			} else if (status === "error") {
				statusBadge.textContent = "P2P Error";
				statusBadge.style.color = "var(--danger)";
			} else {
				statusBadge.textContent = "P2P Off";
			}
		}

		_buildPeerRow(peerInfo, isSelf) {
			const api = global.KeepLocalAPI;
			const item = document.createElement("div");
			item.className = "collab-peer-item";

			const dot = document.createElement("span");
			dot.className = "collab-peer-dot";
			dot.style.background = peerInfo.color || PEER_COLORS[0];
			item.appendChild(dot);

			const nameWrap = document.createElement("span");
			nameWrap.className = "collab-peer-name";
			nameWrap.textContent = peerInfo.name || "Peer";
			if (isSelf) {
				const youTag = document.createElement("b");
				youTag.textContent = " (You)";
				nameWrap.appendChild(youTag);
			}
			item.appendChild(nameWrap);

			const fileRef = peerInfo.activeFile?.id
				? peerInfo.activeFile
				: (peerInfo.cursor?.fileId ? { id: peerInfo.cursor.fileId, name: peerInfo.cursor.fileName || "" } : null);
			if (this.activeScope === "workspace" && fileRef && (fileRef.name || fileRef.id)) {
				const fileName = fileRef.name || (api?.findNode?.(fileRef.id)?.name) || "";
				if (fileName) {
					const isEditing = !!(peerInfo.cursor && (Date.now() - (peerInfo.cursor.updatedAt || 0) < 12000));
					const fileBtn = document.createElement(isSelf ? "span" : "button");
					fileBtn.className = `collab-peer-file${isEditing ? " is-editing" : ""}${isSelf ? "" : " is-clickable"}`;
					fileBtn.title = isSelf
						? `You are viewing ${fileName}`
						: `${peerInfo.name || "Peer"} is ${isEditing ? "editing" : "viewing"} ${fileName} (click to open)`;
					if (!isSelf) {
						fileBtn.type = "button";
						fileBtn.onclick = async () => {
							if (api?.openFileById) {
								await api.openFileById(fileRef.id);
								this.closeModal();
							}
						};
					}
					fileBtn.textContent = `${isEditing ? "✎ " : ""}${fileName}`;
					item.appendChild(fileBtn);
				}
			}

			if (peerInfo.isHost) {
				const role = document.createElement("span");
				role.className = "collab-peer-role";
				role.textContent = "Host";
				item.appendChild(role);
			}

			return item;
		}

		_renderPeers(peers) {
			const peersListEl = document.getElementById("collabPeersList");
			const peerAvatarsEl = document.getElementById("collabPeerAvatars");
			const api = global.KeepLocalAPI;

			if (peersListEl) {
				peersListEl.innerHTML = "";
				const selfFile = (this.activeFileId && api?.findNode) ? api.findNode(this.activeFileId) : (api?.getActiveFile ? api.getActiveFile() : null);
				const selfInfo = {
					name: this.userMeta.name,
					color: this.userMeta.color,
					isHost: this.isHost,
					activeFile: (selfFile && selfFile.type === "file") ? { id: selfFile.id, name: selfFile.name } : null,
					cursor: null
				};
				peersListEl.appendChild(this._buildPeerRow(selfInfo, true));

				peers.forEach((p) => {
					peersListEl.appendChild(this._buildPeerRow(p, false));
				});
			}

			if (peerAvatarsEl) {
				peerAvatarsEl.innerHTML = "";
				peers.slice(0, 4).forEach((p) => {
					const dot = document.createElement("div");
					dot.className = "collab-avatar-bubble";
					dot.style.borderColor = p.color;
					const peerFileName = p.activeFile?.name || p.cursor?.fileName || "";
					dot.title = peerFileName ? `${p.name} — ${peerFileName}` : (p.name || "Peer");
					dot.textContent = (p.name || "P").charAt(0).toUpperCase();
					peerAvatarsEl.appendChild(dot);
				});
			}

			this._renderStatus("connected", Math.max(peers.length, this.provider?.getPeerCount() || 0));
		}

		_updateUrlHash() {
			if (!this.activeRoomId) return;
			const hash = `#/collab/${this.activeScope}/${encodeURIComponent(this.activeRoomId)}`;
			if (window.location.hash !== hash) {
				window.history.replaceState(null, "", hash);
			}
		}

		_cleanUrlHash() {
			if (window.location.hash.startsWith("#/collab/")) {
				window.history.replaceState(null, "", window.location.pathname + window.location.search);
			}
		}

		/**
		 * Parse room information from URL on app launch
		 */
		checkUrlForSession() {
			const hash = window.location.hash;
			const search = window.location.search;

			let roomId = null;
			let scope = "note";
			let password = "";
			let wsName = "";

			if (hash.startsWith("#/collab/")) {
				const afterHash = hash.replace("#/collab/", "").trim();
				let queryPart = "";
				let pathPart = afterHash;

				if (afterHash.includes("?")) {
					const parts = afterHash.split("?");
					pathPart = parts[0];
					queryPart = parts[1];
				}

				if (pathPart.startsWith("workspace/")) {
					scope = "workspace";
					roomId = decodeURIComponent(pathPart.replace("workspace/", ""));
				} else if (pathPart.startsWith("note/")) {
					scope = "note";
					roomId = decodeURIComponent(pathPart.replace("note/", ""));
				} else {
					roomId = decodeURIComponent(pathPart);
				}

				if (queryPart) {
					const params = new URLSearchParams(queryPart);
					if (params.get("key")) password = params.get("key");
					if (params.get("name")) wsName = params.get("name");
					if (params.get("scope")) scope = params.get("scope");
				}
			} else if (search.includes("collab=")) {
				const params = new URLSearchParams(search);
				roomId = params.get("collab");
				password = params.get("key") || "";
				scope = params.get("scope") || "note";
				wsName = params.get("name") || "";
			}

			if (roomId) {
				let saved = null;
				try {
					if (typeof sessionStorage !== "undefined") {
						const raw = sessionStorage.getItem("keeplocal_collab_session");
						if (raw) saved = JSON.parse(raw);
					}
				} catch (_) { }

				if (saved && saved.roomId === roomId) {
					setTimeout(async () => {
						if (saved.isHost) {
							await this.startHostSession(
								saved.roomId,
								saved.password || password,
								saved.strategy || "torrent",
								saved.scope || scope,
								{
									workspaceId: saved.workspaceId || null,
									fileId: saved.fileId || null,
									resumeYDoc: true
								}
							);
						} else {
							await this.joinSession(
								saved.roomId,
								saved.password || password,
								saved.strategy || "torrent",
								saved.scope || scope,
								saved.wsName || wsName,
								{ resumeYDoc: true }
							);
						}
					}, 350);
					return;
				}

				setTimeout(() => {
					this.openModal({ initialRoomId: roomId, initialPassword: password, scope, wsName });
				}, 400);
			}
		}

		// ============================================================
		// MODAL CONTROLS & CONTEXT-AWARE TARGET PICKER
		// ============================================================

		_bindModalEvents() {
			if (typeof document === "undefined" || this._modalEventsBound) return;
			this._modalEventsBound = true;

			const bindOnceReady = () => {
				const modal = document.getElementById("collabModalOverlay");
				if (modal) {
					modal.addEventListener("click", (e) => {
						if (e.target === modal) {
							this.closeModal();
						}
					});
				}

				document.addEventListener("keydown", (e) => {
					const m = document.getElementById("collabModalOverlay");
					const genericModal = document.getElementById("modalOverlay");
					if (!m || !m.classList.contains("active")) return;
					if (genericModal && genericModal.classList.contains("active")) return;
					if (e.key === "Escape") {
						e.preventDefault();
						this.closeModal();
					}
				});

				const wsSelect = document.getElementById("collabTargetWorkspace");
				if (wsSelect) {
					wsSelect.addEventListener("change", () => {
						this._populateTargetNotes(wsSelect.value);
					});
				}

				const noteSelect = document.getElementById("collabTargetNote");
				if (noteSelect) {
					noteSelect.addEventListener("change", () => {
						this._syncTargetNewInputs();
					});
				}

				const stratEl = document.getElementById("collabHostStrategy");
				const passEl = document.getElementById("collabHostPassword");
				if (stratEl) stratEl.addEventListener("change", () => this._updateAdvancedSummary());
				if (passEl) passEl.addEventListener("input", () => this._updateAdvancedSummary());

				const nameInput = document.getElementById("collabUserNameInput");
				const hintEl = document.getElementById("collabIdentityHint");
				const commitName = (nameVal) => {
					const trimmed = (nameVal || "").trim();
					if (!trimmed) return;
					if (trimmed !== this.userMeta.name) {
						this.saveUserMeta({ name: trimmed });
						if (hintEl) {
							hintEl.textContent = "Saved";
							hintEl.classList.add("is-saved");
							clearTimeout(this._nameSavedHintTimer);
							this._nameSavedHintTimer = setTimeout(() => {
								hintEl.textContent = "Shown to collaborators";
								hintEl.classList.remove("is-saved");
							}, 1400);
						}
					}
				};
				if (nameInput) {
					nameInput.addEventListener("input", () => {
						clearTimeout(this._nameSaveTimer);
						this._nameSaveTimer = setTimeout(() => commitName(nameInput.value), 220);
					});
					nameInput.addEventListener("change", () => {
						clearTimeout(this._nameSaveTimer);
						commitName(nameInput.value);
					});
					nameInput.addEventListener("blur", () => {
						clearTimeout(this._nameSaveTimer);
						if (!nameInput.value.trim()) {
							nameInput.value = this.userMeta.name;
						} else {
							commitName(nameInput.value);
						}
					});
				}
			};

			if (document.readyState === "loading") {
				document.addEventListener("DOMContentLoaded", bindOnceReady);
			} else {
				bindOnceReady();
			}
		}

		_updateAdvancedSummary() {
			if (typeof document === "undefined") return;
			const summaryEl = document.getElementById("collabHostAdvancedSummary");
			if (!summaryEl) return;
			const strat = document.getElementById("collabHostStrategy")?.value === "nostr" ? "Nostr" : "BitTorrent";
			const hasPass = !!(document.getElementById("collabHostPassword")?.value || "").trim();
			summaryEl.textContent = `${strat} · ${hasPass ? "Password protected" : "Open"}`;
		}

		_syncTargetNewInputs() {
			if (typeof document === "undefined") return;
			const wsSelect = document.getElementById("collabTargetWorkspace");
			const noteSelect = document.getElementById("collabTargetNote");
			const newWsGroup = document.getElementById("collabNewWorkspaceNameGroup");
			const newNoteGroup = document.getElementById("collabNewNoteNameGroup");

			const isNewWs = wsSelect && wsSelect.value === "__new__";
			const isNewNote = this.activeScope === "note" && noteSelect && noteSelect.value === "__new__";

			if (newWsGroup) newWsGroup.classList.toggle("hidden", !isNewWs);
			if (newNoteGroup) newNoteGroup.classList.toggle("hidden", !isNewNote);
		}

		_syncTargetPickerScopeUI() {
			if (typeof document === "undefined") return;
			const picker = document.getElementById("collabTargetPicker");
			const grid = document.getElementById("collabTargetGrid");
			const noteGroup = document.getElementById("collabNoteSelectGroup");
			if (!picker) return;

			if (!this._targetContextActive) {
				const api = global.KeepLocalAPI;
				const activeFile = api?.getActiveFile ? api.getActiveFile() : null;
				if (!activeFile && this.activeScope === "note") {
					picker.classList.remove("hidden");
				} else {
					picker.classList.add("hidden");
					return;
				}
			} else {
				picker.classList.remove("hidden");
			}

			const isNoteScope = this.activeScope === "note";
			if (noteGroup) noteGroup.classList.toggle("hidden", !isNoteScope);
			if (grid) grid.classList.toggle("single-col", !isNoteScope);
			this._syncTargetNewInputs();
		}

		async _populateTargetNotes(wsId, preferredFileId = null) {
			if (typeof document === "undefined") return;
			const noteSelect = document.getElementById("collabTargetNote");
			const hintEl = document.getElementById("collabTargetHint");
			const hintText = document.getElementById("collabTargetHintText");
			if (!noteSelect) return;

			noteSelect.innerHTML = "";
			const api = global.KeepLocalAPI;
			const workspaces = (api?.getWorkspaces ? api.getWorkspaces() : []) || [];
			const wsObj = workspaces.find(w => w.id === wsId);

			if (wsId === "__new__") {
				const opt = document.createElement("option");
				opt.value = "__new__";
				opt.textContent = "+ Create new note";
				noteSelect.appendChild(opt);
				noteSelect.value = "__new__";
				if (hintEl && hintText) {
					hintText.textContent = "A new workspace will be created before starting the session.";
					hintEl.classList.remove("hidden");
				}
				this._syncTargetNewInputs();
				return;
			}

			const activeWs = api?.getActiveWorkspace ? api.getActiveWorkspace() : null;
			let wsFiles = [];
			if (activeWs && activeWs.id === wsId && typeof api?.getFiles === "function") {
				wsFiles = api.getFiles() || [];
			} else if (global.KeepLocalDB && typeof global.KeepLocalDB.getFiles === "function") {
				wsFiles = (await global.KeepLocalDB.getFiles(wsId)) || [];
			}

			const notes = flattenCollabNotes(wsFiles);
			for (const n of notes) {
				const opt = document.createElement("option");
				opt.value = n.id;
				opt.textContent = n.path;
				noteSelect.appendChild(opt);
			}

			const newOpt = document.createElement("option");
			newOpt.value = "__new__";
			newOpt.textContent = "+ Create new note…";
			noteSelect.appendChild(newOpt);

			if (preferredFileId && notes.some(n => n.id === preferredFileId)) {
				noteSelect.value = preferredFileId;
			} else if (notes.length > 0) {
				noteSelect.value = notes[0].id;
			} else {
				noteSelect.value = "__new__";
			}

			if (hintEl && hintText) {
				if (notes.length === 0 && wsObj?.folderName) {
					hintText.textContent = `Folder "${wsObj.folderName}" notes load on open, or create a new shared note now.`;
					hintEl.classList.remove("hidden");
				} else if (notes.length === 0 && this.activeScope === "note") {
					hintText.textContent = `"${wsObj?.name || "This workspace"}" has no notes yet — a new note will be created.`;
					hintEl.classList.remove("hidden");
				} else {
					hintEl.classList.add("hidden");
				}
			}

			this._syncTargetNewInputs();
		}

		async _populateTargetPicker(preset = {}) {
			if (typeof document === "undefined") return;
			const wsSelect = document.getElementById("collabTargetWorkspace");
			const newWsInput = document.getElementById("collabNewWorkspaceName");
			const newNoteInput = document.getElementById("collabNewNoteName");
			if (!wsSelect) return;

			const api = global.KeepLocalAPI;
			let workspaces = api?.getWorkspaces ? api.getWorkspaces() : null;
			if ((!workspaces || workspaces.length === 0) && global.KeepLocalDB?.getWorkspaces) {
				workspaces = await global.KeepLocalDB.getWorkspaces();
			}
			const sorted = [...(workspaces || [])].sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));

			wsSelect.innerHTML = "";
			for (const ws of sorted) {
				const opt = document.createElement("option");
				opt.value = ws.id;
				const count = ws.fileCount || 0;
				const suffix = ws.folderName ? " · Folder" : "";
				opt.textContent = `${ws.name} (${count} file${count === 1 ? "" : "s"}${suffix})`;
				wsSelect.appendChild(opt);
			}

			const newWsOpt = document.createElement("option");
			newWsOpt.value = "__new__";
			newWsOpt.textContent = "+ Create new workspace…";
			wsSelect.appendChild(newWsOpt);

			const activeWs = api?.getActiveWorkspace ? api.getActiveWorkspace() : null;
			const activeFile = api?.getActiveFile ? api.getActiveFile() : null;

			let chosenWsId = "__new__";
			if (preset.workspaceId && sorted.some(w => w.id === preset.workspaceId)) {
				chosenWsId = preset.workspaceId;
			} else if (activeWs && sorted.some(w => w.id === activeWs.id)) {
				chosenWsId = activeWs.id;
			} else if (sorted.length > 0) {
				chosenWsId = sorted[0].id;
			}

			wsSelect.value = chosenWsId;
			if (newWsInput && !newWsInput.value) newWsInput.value = "Shared Workspace";
			if (newNoteInput && !newNoteInput.value) newNoteInput.value = "Shared_Notes.md";

			await this._populateTargetNotes(chosenWsId, activeFile?.id || null);
			this._syncTargetPickerScopeUI();
		}

		_buildShareLink(roomId, password = "", scope = "note", nameHint = "") {
			const cleanRoom = encodeURIComponent(roomId || "");
			const cleanScope = (scope === "workspace") ? "workspace" : "note";
			const params = [];
			if (nameHint) params.push(`name=${encodeURIComponent(nameHint)}`);
			if (password) params.push(`key=${encodeURIComponent(password)}`);
			const qs = params.length ? `?${params.join("&")}` : "";
			return `${window.location.origin}${window.location.pathname}#/collab/${cleanScope}/${cleanRoom}${qs}`;
		}

		openModal(preset = {}) {
			const modal = document.getElementById("collabModalOverlay");
			if (!modal) return;
			this._bindModalEvents();

			const insecureBanner = document.getElementById("collabInsecureBanner");
			const localhostLink = document.getElementById("collabLocalhostLink");
			if (insecureBanner) {
				const isLanIp = typeof window !== "undefined" && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1";
				const isSecure = (typeof window !== "undefined" && window.isSecureContext) || (typeof crypto !== "undefined" && !!crypto?.subtle);
				if (!isSecure && isLanIp) {
					insecureBanner.classList.remove("hidden");
					if (localhostLink) {
						localhostLink.href = `http://localhost:${window.location.port || 8000}${window.location.pathname}${window.location.search}${window.location.hash}`;
					}
				} else {
					insecureBanner.classList.add("hidden");
				}
			}

			const hostTab = document.getElementById("collabTabHost");
			const joinTab = document.getElementById("collabTabJoin");
			const identityBar = document.getElementById("collabIdentityBar");
			const hostSection = document.getElementById("collabHostSection");
			const joinSection = document.getElementById("collabJoinSection");
			const activeSection = document.getElementById("collabActiveSection");

			const hostRoomInput = document.getElementById("collabHostRoomId");
			const joinRoomInput = document.getElementById("collabJoinRoomId");
			const joinPassInput = document.getElementById("collabJoinPassword");
			const nameInput = document.getElementById("collabUserNameInput");

			// Update scope card copy contextually (Welcome screen vs active Editor)
			const api = global.KeepLocalAPI;
			const activeFile = api?.getActiveFile ? api.getActiveFile() : null;
			const activeWs = api?.getActiveWorkspace ? api.getActiveWorkspace() : null;
			const isWelcomeVisible = api?.isWelcomeVisible ? api.isWelcomeVisible() : false;
			const isWelcomeContext = !!(isWelcomeVisible || !activeWs || preset.workspaceId);
			this._targetContextActive = isWelcomeContext;

			const noteTitleEl = document.getElementById("collabScopeNoteTitle");
			const noteDesc = document.getElementById("collabScopeNoteDesc");
			const wsTitleEl = document.getElementById("collabScopeWorkspaceTitle");
			const wsDesc = document.getElementById("collabScopeWorkspaceDesc");

			if (isWelcomeContext) {
				if (noteTitleEl) noteTitleEl.textContent = "Share a Note";
				if (noteDesc) noteDesc.textContent = "Pick an existing note or create a new one";
				if (wsTitleEl) wsTitleEl.textContent = "Share a Workspace";
				if (wsDesc) wsDesc.textContent = "Choose a workspace to sync all notes";
			} else {
				if (noteTitleEl) noteTitleEl.textContent = "Share Active Note";
				if (noteDesc) {
					noteDesc.textContent = activeFile ? `Collaborate on: ${activeFile.name}` : "Pick or create a note in this workspace";
				}
				if (wsTitleEl) wsTitleEl.textContent = "Share Entire Workspace";
				if (wsDesc) {
					wsDesc.textContent = activeWs ? `Sync all notes in "${activeWs.name}"` : "Sync all notes & folders";
				}
			}

			if (nameInput) nameInput.value = this.userMeta.name;

			if (this.isActive()) {
				// Show Active Session details (keep display name editable live!)
				if (hostTab) hostTab.classList.add("hidden");
				if (joinTab) joinTab.classList.add("hidden");
				if (identityBar) identityBar.classList.remove("hidden");
				if (hostSection) hostSection.classList.add("hidden");
				if (joinSection) joinSection.classList.add("hidden");
				if (activeSection) activeSection.classList.remove("hidden");

				const linkInput = document.getElementById("collabShareLinkInput");
				if (linkInput) {
					const shareName = (this.activeScope === "workspace")
						? (activeWs?.name || "")
						: (activeFile?.name || "");
					linkInput.value = this._buildShareLink(
						this.activeRoomId,
						this.activePassword || "",
						this.activeScope,
						shareName
					);
				}
				const activeRoomSpan = document.getElementById("collabActiveRoomText");
				if (activeRoomSpan) activeRoomSpan.textContent = `${this.activeRoomId} (${this.activeScope})`;
				this._renderPeers(this.getPeersList());
			} else {
				if (hostTab) hostTab.classList.remove("hidden");
				if (joinTab) joinTab.classList.remove("hidden");
				if (identityBar) identityBar.classList.remove("hidden");
				if (activeSection) activeSection.classList.add("hidden");

				const desiredScope = preset.scope || (isWelcomeContext && preset.workspaceId ? "workspace" : this.activeScope || "note");
				if (typeof global.switchCollabScope === "function") {
					global.switchCollabScope(desiredScope);
				} else {
					this.setScope(desiredScope);
				}

				const randomSlug = "room-" + Math.random().toString(36).slice(2, 8);
				if (hostRoomInput && !hostRoomInput.value.trim()) {
					hostRoomInput.value = randomSlug;
				}

				if (preset.initialRoomId || preset.tab === "join") {
					// Switch to join tab
					if (hostTab) hostTab.classList.remove("active");
					if (joinTab) joinTab.classList.add("active");
					if (hostSection) hostSection.classList.add("hidden");
					if (joinSection) joinSection.classList.remove("hidden");
					if (joinRoomInput && preset.initialRoomId) joinRoomInput.value = preset.initialRoomId;
					if (joinPassInput && preset.initialPassword) joinPassInput.value = preset.initialPassword;
				} else {
					// Switch to host tab with generated room ID
					if (hostTab) hostTab.classList.add("active");
					if (joinTab) joinTab.classList.remove("active");
					if (hostSection) hostSection.classList.remove("hidden");
					if (joinSection) joinSection.classList.add("hidden");
					if (hostRoomInput) hostRoomInput.value = randomSlug;
				}

				this._populateTargetPicker(preset);
				this._updateAdvancedSummary();
			}

			modal.classList.add("active");
			if (window.lucide) window.lucide.createIcons();
		}

		closeModal() {
			const modal = document.getElementById("collabModalOverlay");
			if (modal) modal.classList.remove("active");
		}
	}

	// ============================================================
	// GLOBAL UI ACTIONS (Window Handlers)
	// ============================================================

	global.switchCollabTab = function (tab) {
		const hostTab = document.getElementById("collabTabHost");
		const joinTab = document.getElementById("collabTabJoin");
		const hostSection = document.getElementById("collabHostSection");
		const joinSection = document.getElementById("collabJoinSection");

		if (tab === "host") {
			if (hostTab) hostTab.classList.add("active");
			if (joinTab) joinTab.classList.remove("active");
			if (hostSection) hostSection.classList.remove("hidden");
			if (joinSection) joinSection.classList.add("hidden");
			const hostRoomInput = document.getElementById("collabHostRoomId");
			if (hostRoomInput && !hostRoomInput.value.trim()) {
				hostRoomInput.value = "room-" + Math.random().toString(36).slice(2, 8);
			}
		} else {
			if (hostTab) hostTab.classList.remove("active");
			if (joinTab) joinTab.classList.add("active");
			if (hostSection) hostSection.classList.add("hidden");
			if (joinSection) joinSection.classList.remove("hidden");
		}
	};

	global.generateNewRoomCode = function () {
		const hostRoomInput = document.getElementById("collabHostRoomId");
		if (hostRoomInput) {
			hostRoomInput.value = "room-" + Math.random().toString(36).slice(2, 8);
		}
	};

	global.startHostCollabFromModal = async function () {
		const nameInput = document.getElementById("collabUserNameInput");
		const roomInput = document.getElementById("collabHostRoomId");
		const passInput = document.getElementById("collabHostPassword");
		const stratInput = document.getElementById("collabHostStrategy");

		if (nameInput && nameInput.value.trim()) {
			global.KeepLocalCollabManager.saveUserMeta({ name: nameInput.value.trim() });
		}

		const roomId = roomInput?.value.trim() || ("room-" + Math.random().toString(36).slice(2, 8));
		const password = passInput?.value.trim() || "";
		const strategy = stratInput?.value || "torrent";
		const scope = global.KeepLocalCollabManager.getScope() || "note";

		const targetPicker = document.getElementById("collabTargetPicker");
		let targetOptions = null;
		if (targetPicker && !targetPicker.classList.contains("hidden")) {
			const wsSelect = document.getElementById("collabTargetWorkspace");
			const noteSelect = document.getElementById("collabTargetNote");
			const newWsInput = document.getElementById("collabNewWorkspaceName");
			const newNoteInput = document.getElementById("collabNewNoteName");
			targetOptions = {
				workspaceId: wsSelect?.value || null,
				newWorkspaceName: newWsInput?.value.trim() || "Shared Workspace",
				fileId: noteSelect?.value || null,
				newNoteName: newNoteInput?.value.trim() || "Shared_Notes.md"
			};
		}

		const success = await global.KeepLocalCollabManager.startHostSession(roomId, password, strategy, scope, targetOptions);
		if (success) {
			const api = global.KeepLocalAPI;
			const ws = api?.getActiveWorkspace ? api.getActiveWorkspace() : null;
			const shareName = (scope === "workspace")
				? (ws ? ws.name : "")
				: (api?.getActiveFile?.()?.name || "");
			const link = global.KeepLocalCollabManager._buildShareLink(roomId, password, scope, shareName);
			const linkInput = document.getElementById("collabShareLinkInput");
			if (linkInput) linkInput.value = link;

			// Switch view to active while keeping display name editable
			const hostTab = document.getElementById("collabTabHost");
			const joinTab = document.getElementById("collabTabJoin");
			const identityBar = document.getElementById("collabIdentityBar");
			const hostSection = document.getElementById("collabHostSection");
			const joinSection = document.getElementById("collabJoinSection");
			const activeSection = document.getElementById("collabActiveSection");
			if (hostTab) hostTab.classList.add("hidden");
			if (joinTab) joinTab.classList.add("hidden");
			if (identityBar) identityBar.classList.remove("hidden");
			if (hostSection) hostSection.classList.add("hidden");
			if (joinSection) joinSection.classList.add("hidden");
			if (activeSection) activeSection.classList.remove("hidden");

			const activeRoomSpan = document.getElementById("collabActiveRoomText");
			if (activeRoomSpan) activeRoomSpan.textContent = `${roomId} (${scope})`;
			global.KeepLocalCollabManager._renderPeers(global.KeepLocalCollabManager.getPeersList());
			if (window.lucide) window.lucide.createIcons();
		}
	};

	global.joinCollabFromModal = async function () {
		const nameInput = document.getElementById("collabUserNameInput");
		const roomInput = document.getElementById("collabJoinRoomId");
		const passInput = document.getElementById("collabJoinPassword");
		const stratInput = document.getElementById("collabJoinStrategy");

		if (nameInput && nameInput.value.trim()) {
			global.KeepLocalCollabManager.saveUserMeta({ name: nameInput.value.trim() });
		}

		let raw = roomInput?.value.trim() || "";
		if (!raw) {
			showCollabNotice("Missing Room Code", "Please enter a Room ID or paste an invite link.");
			return;
		}

		let roomId = raw;
		let scope = "note";
		let password = passInput?.value.trim() || "";
		let wsName = "";

		// If user pasted a full URL
		if (raw.includes("#/collab/")) {
			const parts = raw.split("#/collab/");
			const afterHash = parts[1];
			let pathPart = afterHash;
			let queryPart = "";

			if (afterHash.includes("?")) {
				const splitQuery = afterHash.split("?");
				pathPart = splitQuery[0];
				queryPart = splitQuery[1];
			}

			if (pathPart.startsWith("workspace/")) {
				scope = "workspace";
				roomId = decodeURIComponent(pathPart.replace("workspace/", ""));
			} else if (pathPart.startsWith("note/")) {
				scope = "note";
				roomId = decodeURIComponent(pathPart.replace("note/", ""));
			} else {
				roomId = decodeURIComponent(pathPart);
			}

			if (queryPart) {
				const params = new URLSearchParams(queryPart);
				if (params.get("key")) password = params.get("key");
				if (params.get("name")) wsName = params.get("name");
				if (params.get("scope")) scope = params.get("scope");
			}
		}

		const strategy = stratInput?.value || "torrent";
		const success = await global.KeepLocalCollabManager.joinSession(roomId, password, strategy, scope, wsName);
		if (success) {
			const linkInput = document.getElementById("collabShareLinkInput");
			if (linkInput) {
				linkInput.value = global.KeepLocalCollabManager._buildShareLink(roomId, password, scope, wsName);
			}

			// Close modal immediately so the user can interact directly with the collaborative canvas
			global.KeepLocalCollabManager.closeModal();
		}
	};

	global.copyCollabInviteLink = function () {
		const linkInput = document.getElementById("collabShareLinkInput");
		const copyBtn = document.getElementById("collabCopyLinkBtn");
		if (!linkInput) return;

		const showSuccess = () => {
			if (copyBtn) {
				const originalHtml = copyBtn.innerHTML;
				copyBtn.innerHTML = '<i data-lucide="check" size="13"></i> <span>Copied!</span>';
				if (window.lucide) window.lucide.createIcons();
				setTimeout(() => {
					copyBtn.innerHTML = originalHtml;
					if (window.lucide) window.lucide.createIcons();
				}, 2000);
			}
		};

		linkInput.focus();
		linkInput.select();

		if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
			navigator.clipboard.writeText(linkInput.value).then(showSuccess).catch(() => {
				fallbackExecCommand();
			});
		} else {
			fallbackExecCommand();
		}

		function fallbackExecCommand() {
			try {
				const success = document.execCommand("copy");
				if (success) {
					showSuccess();
				} else {
					showCollabNotice("Copy Invite Link", linkInput.value);
				}
			} catch (_) {
				showCollabNotice("Copy Invite Link", linkInput.value);
			}
		}
	};

	global.leaveCollabFromModal = function () {
		global.KeepLocalCollabManager.leaveSession();
		global.KeepLocalCollabManager.closeModal();
	};

	// Attach to global scope
	global.KeepLocalCollab = global.KeepLocalCollab || {};
	global.KeepLocalCollab.Provider = KeepLocalTrysteroProvider;
	global.KeepLocalCollab.Manager = KeepLocalCollabManager;
	global.KeepLocalCollabManager = new KeepLocalCollabManager();

	// Initialize after DOM ready
	if (typeof document !== "undefined") {
		document.addEventListener("DOMContentLoaded", () => {
			global.KeepLocalCollabManager.checkUrlForSession();
		});
	}

})(typeof window !== "undefined" ? window : globalThis);
