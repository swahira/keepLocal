/* ============================================================
   KEEPLOCAL — script.js
   Workspace system + Editor integration
   ============================================================ */
document.addEventListener("DOMContentLoaded", async () => {

	// ============================================================
	// GLOBAL STATE
	// ============================================================
	let workspaces = [];    // [{id, name, createdAt, lastOpenedAt, folderName, fileCount}]
	let openTabs = [];    // [fileId1, fileId2, ...] open tab IDs
	let isWordWrap = false; // word wrap toggle
	let activeWsId = null;  // currently open workspace id
	let files = [];    // files for active workspace
	let selectedId = null;
	let selectedTreeId = null;
	let explorerRootSelected = false;
	let theme = "dark";
	let fontSize = 14;
	let searchQuery = "";
	let wsCardSearchQuery = "";
	let importIdCounter = 0;
	let workspaceHandle = null;  // FileSystemDirectoryHandle
	let fsPermissionGranted = false; // true if workspaceHandle has granted readwrite permission
	let editorMode = (typeof localStorage !== "undefined" && localStorage.getItem("keeplocal_editor_mode")) || "block";
	let editorInstance = null;
	let isInitEditor = false;
	let isLocalUserEditing = false;
	let lastLocalUserEditTime = 0;
	let editorLoadedFileId = null;
	let csvPreviewFileId = null;
	let isAddingFile = false;
	let isOpenTabInProgress = false;
	let editorSaveTimer = null;
	let draggedId = null;
	let inlineRenameId = null;
	let inlineRenameTimer = null;
	let pendingDeletions = []; // [{ pathParts: string[], name: string }]

	// ============================================================
	// DOM REFS
	// ============================================================
	const welcomeScreen = document.getElementById("welcomeScreen");
	const appShell = document.getElementById("appShell");
	const tabsListEl = document.getElementById("tabsList");
	const workspacesList = document.getElementById("workspacesList");
	const workspacesEmpty = document.getElementById("workspacesEmpty");
	const wsCountBadge = document.getElementById("wsCountBadge");
	const sidebarWsName = document.getElementById("sidebarWsName");
	const wsStatusBadge = document.getElementById("wsStatusBadge");
	const saveWorkspaceBtn = document.getElementById("saveWorkspaceBtn");
	const browserSupportMsg = document.getElementById("browserSupportMessage");
	const fileTreeEl = document.getElementById("fileTree");
	const breadcrumbEl = document.getElementById("breadcrumb");
	const cursorPosSpan = document.getElementById("cursorPos");
	const editorStatusSpan = document.getElementById("editorStatus");
	const editorjsWrapper = document.getElementById("editorjs");
	const plainWrapper = document.getElementById("plainEditorWrapper");
	const editorEmptyState = document.getElementById("editorEmptyState");
	const lineNumbersEl = document.getElementById("lineNumbers");
	const editorTextarea = document.getElementById("editor");
	const modeSwitchGroup = document.getElementById("modeSwitchGroup");
	const modeBlockBtn = document.getElementById("modeBlockBtn");
	const modePlainBtn = document.getElementById("modePlainBtn");
	const textControlsGroup = document.getElementById("textControlsGroup");
	const editorLoadingOverlay = document.getElementById("editorLoadingOverlay");
	const editorLoadingText = document.getElementById("editorLoadingText");

	function showEditorLoading(message = "Loading note…") {
		if (!editorLoadingOverlay) return;
		if (editorLoadingText) editorLoadingText.textContent = message;
		editorLoadingOverlay.classList.remove("hidden");
	}

	function hideEditorLoading() {
		if (!editorLoadingOverlay) return;
		editorLoadingOverlay.classList.add("hidden");
	}

	function isMarkdownFile(filename) {
		if (!filename) return false;
		const ext = filename.split(".").pop()?.toLowerCase();
		return ext === "md" || ext === "markdown";
	}

	function isImageFile(filename) {
		if (!filename) return false;
		const ext = filename.split(".").pop()?.toLowerCase();
		return ["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif"].includes(ext);
	}

	function getImageMimeType(filename) {
		if (!filename) return "image/png";
		const ext = filename.split(".").pop()?.toLowerCase();
		const map = {
			webp: "image/webp",
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			gif: "image/gif",
			svg: "image/svg+xml",
			bmp: "image/bmp",
			ico: "image/x-icon",
			avif: "image/avif"
		};
		return map[ext] || "image/png";
	}

	function isBinaryDocumentFile(filename) {
		return KeepLocalMarkdown.isBinaryDocumentFile(filename);
	}

	function isDocumentFile(filename) {
		return KeepLocalMarkdown.isDocumentFile(filename);
	}

	function getDocumentCategory(filename) {
		return KeepLocalMarkdown.getDocumentCategory(filename);
	}

	function getDocumentMimeType(filename) {
		return KeepLocalMarkdown.getDocumentMimeType(filename);
	}

	function isActiveDocumentView(file) {
		if (!file || file.type !== "file" || isImageFile(file.name)) return false;
		if (isBinaryDocumentFile(file.name) || file.isBinary) return true;
		return csvPreviewFileId === file.id && getDocumentCategory(file.name) === "spreadsheet";
	}

	// ============================================================
	// FEATURE DETECTION
	// ============================================================
	if (window.location.hostname === "0.0.0.0") {
		const redirectUrl = `${window.location.protocol}//localhost:${window.location.port || 8000}${window.location.pathname}${window.location.search}${window.location.hash}`;
		window.location.replace(redirectUrl);
	}

	const isSecure = window.isSecureContext;
	const supportsFS = "showDirectoryPicker" in window;

	// ============================================================
	// INDEXEDDB DELEGATION (KeepLocalDB)
	// ============================================================
	const idbSet = (key, val) => KeepLocalDB.set(KeepLocalDB.STORES.HANDLES, key, val);
	const idbGet = (key) => KeepLocalDB.get(KeepLocalDB.STORES.HANDLES, key);
	const idbDel = (key) => KeepLocalDB.del(KeepLocalDB.STORES.HANDLES, key);

	// ============================================================
	// UNIQUE ID
	// ============================================================
	function uid(type) {
		importIdCounter++;
		return (type === "folder" ? "d_" : type === "ws" ? "ws_" : "f_")
			+ Date.now() + "_" + importIdCounter + "_" + Math.random().toString(36).slice(2, 6);
	}

	// ============================================================
	// WORKSPACE PERSISTENCE & STORAGE QUOTA MONITORING
	// ============================================================
	let lastQuotaWarningTime = 0;
	const QUOTA_WARNING_COOLDOWN_MS = 60000;

	function isQuotaExceededError(err) {
		return (
			err instanceof DOMException &&
			(err.code === 22 ||
				err.code === 1014 ||
				err.name === "QuotaExceededError" ||
				err.name === "NS_ERROR_DOM_QUOTA_REACHED")
		);
	}

	function handleStorageError(err, context = "") {
		console.warn(`Storage error in ${context}:`, err);
		if (isQuotaExceededError(err)) {
			updateStorageQuotaUI(true /* isFull */);
			notifyStorageQuotaExceeded();
		}
	}

	async function checkStorageQuota() {
		if (workspaceHandle && fsPermissionGranted) {
			updateStorageQuotaUI(false, 0);
			return;
		}
		try {
			const est = await KeepLocalDB.getStorageEstimate();
			if (est && est.isSupported && est.quota > 0) {
				const pct = est.percentage;
				if (pct >= 80) {
					updateStorageQuotaUI(pct >= 95, pct);
				} else {
					updateStorageQuotaUI(false, pct);
				}
			} else {
				updateStorageQuotaUI(false, 0);
			}
		} catch (_) {
			updateStorageQuotaUI(false, 0);
		}
	}

	function updateStorageQuotaUI(isFull, pct = 0) {
		const banner = document.getElementById("storageQuotaBanner");
		const text = document.getElementById("storageQuotaText");
		if (!banner) return;

		if (workspaceHandle && fsPermissionGranted) {
			banner.classList.add("hidden");
			return;
		}

		const quotaBtn = banner.querySelector(".storage-quota-btn");
		const isUnauthorizedFolder = workspaceHandle && !fsPermissionGranted;

		if (quotaBtn) {
			if (isUnauthorizedFolder) {
				quotaBtn.textContent = "Authorize";
				quotaBtn.onclick = () => requestReauthorization();
			} else {
				quotaBtn.textContent = "Connect";
				quotaBtn.onclick = () => saveWorkspace();
			}
		}

		if (isFull) {
			banner.className = "storage-quota-banner danger";
			if (text) {
				text.textContent = isUnauthorizedFolder
					? "Storage full! Re-authorize folder"
					: "Storage full! Connect folder";
			}
			banner.classList.remove("hidden");
			if (window.lucide) window.lucide.createIcons();
		} else if (pct >= 80) {
			banner.className = "storage-quota-banner warning";
			if (text) text.textContent = `Storage ~${pct}% full`;
			banner.classList.remove("hidden");
			if (window.lucide) window.lucide.createIcons();
		} else {
			banner.classList.add("hidden");
		}
	}

	function notifyStorageQuotaExceeded() {
		if (workspaceHandle && fsPermissionGranted) return; // files are safely on physical disk
		const now = Date.now();
		if (now - lastQuotaWarningTime < QUOTA_WARNING_COOLDOWN_MS) return;
		lastQuotaWarningTime = now;

		if (supportsFS) {
			const isUnauthorizedFolder = workspaceHandle && !fsPermissionGranted;
			showChoiceModal({
				title: "Browser Storage Limit Reached",
				message: isUnauthorizedFolder
					? `Your browser's storage limit has been reached, and folder "${workspaceHandle.name}" is not authorized. Grant folder access to save unlimited notes directly to your hard drive.`
					: "Your browser's storage quota has been reached. New changes cannot be saved locally. Connect a computer folder to save unlimited notes directly to your hard drive, or export your notes.",
				choices: [
					{
						label: isUnauthorizedFolder ? "Re-authorize Folder (Recommended)" : "Connect Folder (Recommended)",
						description: isUnauthorizedFolder
							? `Grant disk write permission to "${workspaceHandle.name}".`
							: "Save unlimited files directly to your computer's hard drive.",
						action: isUnauthorizedFolder ? "reauth" : "connect",
						primary: true
					},
					{
						label: "Export ZIP Backup",
						description: "Download a ZIP archive containing all your workspace notes.",
						action: "export"
					},
					{
						label: "Dismiss",
						description: "Continue editing (unsaved changes will not persist across browser reloads).",
						action: "dismiss"
					}
				],
				onSelect: (action) => {
					if (action === "reauth") {
						requestReauthorization();
					} else if (action === "connect") {
						saveWorkspace();
					} else if (action === "export") {
						exportAll();
					}
				}
			});
		} else {
			showAlertModal(
				"Browser Storage Full",
				"Your browser's storage limit has been reached. Please export your notes or delete unneeded files to free up space."
			);
		}
	}

	function saveWorkspaceMeta() {
		try {
			KeepLocalDB.saveWorkspaces(workspaces).catch(e => handleStorageError(e, "saveWorkspaceMeta"));
		} catch (e) {
			handleStorageError(e, "saveWorkspaceMeta");
		}
	}
	async function loadWorkspaceMeta() {
		try {
			workspaces = await KeepLocalDB.getWorkspaces();
		} catch (e) {
			console.warn("loadWorkspaceMeta:", e);
			workspaces = [];
		}
	}

	let isOptimizingWsFiles = false;
	async function optimizeOversizedFiles(wsId) {
		if (isOptimizingWsFiles) return;
		isOptimizingWsFiles = true;
		try {
			let modified = false;
			const processNode = async (node) => {
				if (node.type === "file" && typeof node.content === "string") {
					if (node.content.includes("data:image/") && node.content.length > 150 * 1024) {
						const regex = /data:image\/(?:png|jpeg|jpg);base64,[A-Za-z0-9+/=]{1000,}/g;
						const matches = node.content.match(regex);
						if (matches && matches.length > 0) {
							let newContent = node.content;
							for (const match of matches) {
								if (match.length > 80 * 1024) {
									const comp = await compressDataUrl(match);
									if (comp && comp.length < match.length) {
										newContent = newContent.replace(match, comp);
										modified = true;
									}
								}
							}
							node.content = newContent;
						}
					}
				}
				if (node.children) {
					for (const child of node.children) {
						await processNode(child);
					}
				}
			};
			for (const f of files) {
				await processNode(f);
			}
			if (modified && wsId) {
				await KeepLocalDB.saveFiles(wsId, files);
				checkStorageQuota();
			}
		} catch (_) { }
		finally {
			isOptimizingWsFiles = false;
		}
	}

	function saveWsFiles(wsId) {
		if (!wsId) return Promise.resolve();
		return KeepLocalDB.saveFiles(wsId, files).then(() => {
			checkStorageQuota();
		}).catch(e => {
			handleStorageError(e, "saveWsFiles");
			if (isQuotaExceededError(e)) {
				optimizeOversizedFiles(wsId);
			}
		});
	}
	async function loadWsFiles(wsId) {
		try {
			files = await KeepLocalDB.getFiles(wsId);
			checkStorageQuota();
		} catch (e) {
			console.warn("loadWsFiles:", e);
			files = [];
		}
	}

	function saveWsConfig(wsId) {
		if (!wsId) return Promise.resolve();
		const sidebar = document.querySelector(".sidebar");
		return KeepLocalDB.saveConfig(wsId, {
			theme, fontSize, selectedId, editorMode, openTabs, isWordWrap,
			sidebarWidth: sidebar ? sidebar.offsetWidth : undefined
		}).catch(e => {
			handleStorageError(e, "saveWsConfig");
		});
	}
	async function loadWsConfig(wsId) {
		try {
			const c = await KeepLocalDB.getConfig(wsId);
			const sidebar = document.querySelector(".sidebar");
			if (c) {
				const globalTheme = localStorage.getItem("keeplocal_global_theme");
				theme = globalTheme || c.theme || "dark";
				fontSize = Number.isFinite(Number(c.fontSize))
					? Number(c.fontSize)
					: 14;
				selectedId = c.selectedId || null;
				editorMode = c.editorMode || (typeof localStorage !== "undefined" && localStorage.getItem("keeplocal_editor_mode")) || "block";
				openTabs = Array.isArray(c.openTabs) ? c.openTabs : [];
				isWordWrap = !!c.isWordWrap;
				if (c.sidebarWidth) {
					document.documentElement.style.setProperty("--sidebar-width", c.sidebarWidth + "px");
				} else {
					document.documentElement.style.removeProperty("--sidebar-width");
				}
				if (sidebar) sidebar.style.width = "";
			} else {
				openTabs = [];
				isWordWrap = false;
				document.documentElement.style.removeProperty("--sidebar-width");
				if (sidebar) sidebar.style.width = "";
			}
		} catch (e) {
			console.warn("loadWsConfig:", e);
			openTabs = [];
			isWordWrap = false;
			document.documentElement.style.removeProperty("--sidebar-width");
			const sidebar = document.querySelector(".sidebar");
			if (sidebar) sidebar.style.width = "";
		}
	}

	async function deleteWsData(wsId) {
		if (!wsId) return;
		try {
			await KeepLocalDB.deleteWorkspaceData(wsId);
		} catch (_) { }
		checkStorageQuota();
	}

	function queueDiskDeletion(pathParts, name) {
		if (!name) return;
		pendingDeletions.push({ pathParts: [...pathParts], name });
		if (activeWsId) saveWsDeletions(activeWsId);
	}

	function saveWsDeletions(wsId) {
		if (!wsId) return Promise.resolve();
		return KeepLocalDB.saveDeletions(wsId, pendingDeletions).catch(e => {
			handleStorageError(e, "saveWsDeletions");
		});
	}

	async function loadWsDeletions(wsId) {
		try {
			pendingDeletions = await KeepLocalDB.getDeletions(wsId);
		} catch {
			pendingDeletions = [];
		}
	}

	function updateWsMeta(wsId, patch) {
		const idx = workspaces.findIndex(w => w.id === wsId);
		if (idx !== -1) {
			Object.assign(workspaces[idx], patch);
			saveWorkspaceMeta();
		}
	}

	// ============================================================
	// WELCOME SCREEN
	// ============================================================
	function showWelcome() {
		document.documentElement.classList.remove("kl-boot-editor");
		welcomeScreen.classList.remove("hidden");
		appShell.classList.add("hidden");
		document.title = "KeepLocal – Workspaces";
		if (window.location.hash !== "#/workspaces" && !window.location.search.includes("view=workspaces") && !window.location.hash.startsWith("#/collab/")) {
			try { history.replaceState(null, "", "#/workspaces"); } catch (_) { }
		}
		renderWorkspaceCards();
		// FS banner
		if (!supportsFS) {
			const fsBanner = document.getElementById("welcomeFsBanner");
			if (fsBanner) {
				fsBanner.classList.remove("hidden");
				if (!isSecure) {
					fsBanner.innerHTML = `<i data-lucide="alert-triangle" size="14"></i> Folder sync requires a Secure Context. Access via <a href="http://localhost:${window.location.port || 8000}" style="color:var(--accent-color);text-decoration:underline;">localhost</a>.`;
					if (window.lucide) window.lucide.createIcons();
				}
			}
			const openFolderBtn = document.getElementById("openFolderBtn");
			if (openFolderBtn) {
				openFolderBtn.disabled = true;
				openFolderBtn.title = !isSecure ? "Requires Secure Context (localhost/HTTPS)" : "Requires Chrome/Edge/Brave";
			}
		}
	}

	function renderWorkspaceCards() {
		workspacesList.innerHTML = "";
		const sharedSection = document.getElementById("sharedWorkspacesSection");
		const sharedList = document.getElementById("sharedWorkspacesList");
		const sharedBadge = document.getElementById("sharedWsCountBadge");
		if (sharedList) sharedList.innerHTML = "";

		const ownedWorkspaces = workspaces.filter(w => !w.isCollab);
		const sharedWorkspaces = workspaces.filter(w => w.isCollab);

		wsCountBadge.textContent = ownedWorkspaces.length;
		if (sharedBadge) sharedBadge.textContent = sharedWorkspaces.length;

		if (sharedSection && sharedList) {
			const sortedShared = [...sharedWorkspaces].sort((a, b) =>
				(b.lastOpenedAt || b.collabLastActiveAt || b.collabJoinedAt || 0) -
				(a.lastOpenedAt || a.collabLastActiveAt || a.collabJoinedAt || 0)
			);
			const filteredShared = wsCardSearchQuery
				? sortedShared.filter(w => w.name.toLowerCase().includes(wsCardSearchQuery))
				: sortedShared;
			sharedSection.classList.toggle("hidden", filteredShared.length === 0);
			for (const ws of filteredShared) {
				sharedList.appendChild(buildWorkspaceCard(ws));
			}
		}

		if (ownedWorkspaces.length === 0) {
			const p = workspacesEmpty?.querySelector("p");
			if (p) p.textContent = "No workspaces yet";
			const small = workspacesEmpty?.querySelector("small");
			if (small) small.textContent = 'Click "New Workspace" to get started';
			workspacesEmpty?.classList.remove("hidden");
			if (window.lucide) window.lucide.createIcons();
			return;
		}

		// Sort by lastOpenedAt desc
		const sorted = [...ownedWorkspaces].sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
		const filtered = wsCardSearchQuery
			? sorted.filter(w => w.name.toLowerCase().includes(wsCardSearchQuery))
			: sorted;

		if (filtered.length === 0) {
			const p = workspacesEmpty?.querySelector("p");
			if (p) p.textContent = "No matching workspaces";
			const small = workspacesEmpty?.querySelector("small");
			if (small) small.textContent = "Try a different search term";
			workspacesEmpty?.classList.remove("hidden");
			if (window.lucide) window.lucide.createIcons();
			return;
		}
		workspacesEmpty?.classList.add("hidden");

		for (const ws of filtered) {
			workspacesList.appendChild(buildWorkspaceCard(ws));
		}

		if (!wsCardSearchQuery) {
			const createHint = document.createElement("button");
			createHint.type = "button";
			createHint.className = "ws-card-create-hint";
			createHint.innerHTML = `
				<div class="ws-card-create-icon">
					<i data-lucide="plus" size="20"></i>
				</div>
				<div class="ws-card-create-text">
					<strong>Create Workspace</strong>
					<small>Start a new local notebook space</small>
				</div>
			`;
			createHint.addEventListener("click", () => createNewWorkspace());
			workspacesList.appendChild(createHint);
		}

		if (window.lucide) window.lucide.createIcons();
	}

	function buildWorkspaceCard(ws) {
		const card = document.createElement("div");
		card.className = "ws-card" + (ws.isCollab ? " collab-shared" : "");
		card.setAttribute("data-wsid", ws.id);
		card.setAttribute("tabindex", "0");
		card.setAttribute("role", "button");
		card.setAttribute("aria-label", `Open workspace ${ws.name}`);

		const relTime = timeAgo(ws.lastOpenedAt || ws.createdAt);
		let folderBadge = "";
		if (ws.isCollab) {
			folderBadge = `<span class="ws-card-badge collab-badge-tag"><i data-lucide="users" size="12"></i>Shared</span>`;
		} else if (ws.folderName) {
			folderBadge = `<span class="ws-card-badge folder-badge"><i data-lucide="folder" size="11"></i>${escHtml(ws.folderName)}</span>`;
		} else {
			folderBadge = `<span class="ws-card-badge local-badge"><i data-lucide="hard-drive" size="11"></i>Local</span>`;
		}

		card.innerHTML = `
			<div class="ws-card-top">
				<div class="ws-card-name">${escHtml(ws.name)}</div>
				<div class="ws-card-actions more-menu-wrap">
					<button type="button" class="ws-card-btn" title="Workspace options" aria-label="Workspace options for ${escHtml(ws.name)}" onclick="event.stopPropagation(); toggleWsCardMenu(event, '${ws.id}')">
						<i data-lucide="more-horizontal" size="15"></i>
					</button>
					<div class="overflow-menu hidden" id="wsCardMenu_${ws.id}" onclick="event.stopPropagation()">
						<button type="button" class="overflow-menu-item" onclick="closeAllOverflowMenus(); showWorkspaceInfo('${ws.id}')">
							<i data-lucide="info" size="13"></i>
							<span>Info</span>
						</button>
						<button type="button" class="overflow-menu-item" onclick="closeAllOverflowMenus(); shareWorkspaceFromCard('${ws.id}')">
							<i data-lucide="share-2" size="13"></i>
							<span>Share / Collaborate</span>
						</button>
						<button type="button" class="overflow-menu-item" onclick="closeAllOverflowMenus(); renameWorkspace('${ws.id}')">
							<i data-lucide="pencil" size="13"></i>
							<span>Rename</span>
						</button>
						<button type="button" class="overflow-menu-item danger" onclick="closeAllOverflowMenus(); deleteWorkspace('${ws.id}')">
							<i data-lucide="trash-2" size="13"></i>
							<span>Delete</span>
						</button>
					</div>
				</div>
			</div>
			<div class="ws-card-footer">
				${folderBadge}
				<span class="ws-card-stats">${ws.fileCount || 0} file${ws.fileCount !== 1 ? 's' : ''} · ${relTime}</span>
			</div>
		`;

		card.addEventListener("click", () => openWorkspace(ws.id));
		card.addEventListener("keydown", (e) => {
			if (e.target.closest(".ws-card-btn") || e.target.closest(".overflow-menu")) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				openWorkspace(ws.id);
			}
		});
		return card;
	}

	window.shareWorkspaceFromCard = function (wsId) {
		if (window.KeepLocalCollabManager) {
			window.KeepLocalCollabManager.openModal({
				tab: "host",
				workspaceId: wsId,
				scope: "workspace"
			});
		}
	};

	window.closeAllOverflowMenus = function () {
		document.querySelectorAll(".overflow-menu").forEach(m => {
			m.classList.add("hidden");
			m.classList.remove("flip-up");
		});
		document.querySelectorAll(".ws-card.menu-open").forEach(c => c.classList.remove("menu-open"));
	};

	window.toggleExplorerMenu = function (e) {
		if (e) e.stopPropagation();
		const menu = document.getElementById("explorerMoreMenu");
		if (!menu) return;
		const wasHidden = menu.classList.contains("hidden");
		window.closeAllOverflowMenus();
		if (wasHidden) menu.classList.remove("hidden");
	};

	window.toggleWsCardMenu = function (e, wsId) {
		if (e) e.stopPropagation();
		const menu = document.getElementById(`wsCardMenu_${wsId}`);
		if (!menu) return;
		const wasHidden = menu.classList.contains("hidden");
		window.closeAllOverflowMenus();
		if (wasHidden) {
			const card = menu.closest(".ws-card");
			if (card) card.classList.add("menu-open");
			menu.classList.remove("hidden", "flip-up");

			const menuRect = menu.getBoundingClientRect();
			const scrollBody = menu.closest(".welcome-right-body");
			const scrollRect = scrollBody ? scrollBody.getBoundingClientRect() : null;
			const maxBottom = scrollRect
				? Math.min(window.innerHeight, scrollRect.bottom)
				: window.innerHeight;
			const minTop = scrollRect ? Math.max(0, scrollRect.top) : 0;

			if (menuRect.bottom > maxBottom - 8) {
				const btnRect = menu.parentElement?.getBoundingClientRect();
				if (btnRect && btnRect.top - menuRect.height - 6 >= minTop) {
					menu.classList.add("flip-up");
				} else if (scrollBody && typeof scrollBody.scrollBy === "function") {
					scrollBody.scrollBy({ top: menuRect.bottom - maxBottom + 16, behavior: "smooth" });
				}
			}
		}
	};

	document.addEventListener("click", () => {
		window.closeAllOverflowMenus();
	});

	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") window.closeAllOverflowMenus();
	});

	function escHtml(str) {
		return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	}

	function timeAgo(ts) {
		if (!ts) return "Never opened";
		const s = Math.floor((Date.now() - ts) / 1000);
		if (s < 60) return "Just now";
		if (s < 3600) return `${Math.floor(s / 60)}m ago`;
		if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
		if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
		return new Date(ts).toLocaleDateString();
	}

	function formatDateTime(ts) {
		if (!ts || !Number.isFinite(Number(ts))) return "—";
		try {
			return new Date(Number(ts)).toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				year: "numeric",
				hour: "numeric",
				minute: "2-digit"
			});
		} catch {
			return new Date(Number(ts)).toLocaleString();
		}
	}

	function formatTimeOnly(ts) {
		if (!ts || !Number.isFinite(Number(ts))) return "";
		try {
			return new Date(Number(ts)).toLocaleTimeString(undefined, {
				hour: "numeric",
				minute: "2-digit"
			});
		} catch {
			return "";
		}
	}

	function getCollabStrategyLabel(strategy) {
		const map = {
			torrent: "WebTorrent P2P",
			nostr: "Nostr Relays",
			mqtt: "MQTT P2P",
			firebase: "Firebase P2P"
		};
		return map[strategy] || (strategy ? String(strategy).toUpperCase() : "P2P");
	}

	function mergeCollabMembersList(existing = [], incoming = []) {
		const byClientId = new Map();
		const byIdentity = new Map();

		const upsert = (raw) => {
			if (!raw || typeof raw !== "object") return;
			const clientId = raw.clientId ? String(raw.clientId) : "";
			const rawName = String(raw.name || "").trim();
			if (!clientId && (!rawName || rawName === "Connecting…")) return;
			if (!raw.online && rawName === "Connecting…") return;
			const name = rawName || "Collaborator";
			const color = String(raw.color || "").trim() || "#10B981";
			const isHost = !!raw.isHost;
			const joinedAt = Number(raw.joinedAt) || Date.now();
			const lastSeenAt = Number(raw.lastSeenAt) || joinedAt;
			const activeFileName = raw.activeFileName ? String(raw.activeFileName) : "";
			const identityKey = `${isHost ? "1" : "0"}::${name.toLowerCase()}::${color.toLowerCase()}`;

			let entry = clientId ? byClientId.get(clientId) : null;
			const existingSameIdentity = byIdentity.get(identityKey) || null;
			if (!entry && existingSameIdentity && !existingSameIdentity.online) {
				entry = existingSameIdentity;
			}

			if (entry) {
				if (clientId && (!entry.clientId || raw.online)) {
					if (entry.clientId && entry.clientId !== clientId && byClientId.get(entry.clientId) === entry) {
						byClientId.delete(entry.clientId);
					}
					entry.clientId = clientId;
					byClientId.set(clientId, entry);
				}
				entry.name = name || entry.name;
				entry.color = color || entry.color;
				entry.isHost = entry.isHost || isHost;
				entry.joinedAt = Math.min(entry.joinedAt || joinedAt, joinedAt);
				entry.lastSeenAt = Math.max(entry.lastSeenAt || lastSeenAt, lastSeenAt);
				if (activeFileName) entry.activeFileName = activeFileName;
				if (raw.online) entry.online = true;
				if (raw.isSelf) entry.isSelf = true;
			} else {
				entry = {
					clientId,
					name,
					color,
					isHost,
					joinedAt,
					lastSeenAt,
					activeFileName,
					online: !!raw.online,
					isSelf: !!raw.isSelf
				};
				if (clientId) byClientId.set(clientId, entry);
				if (!existingSameIdentity) byIdentity.set(identityKey, entry);
			}
		};

		(Array.isArray(existing) ? existing : []).forEach(m => upsert({ ...m, online: false }));
		(Array.isArray(incoming) ? incoming : []).forEach(m => upsert(m));

		return Array.from(new Set([...byClientId.values(), ...byIdentity.values()])).sort((a, b) => {
			if (!!b.isHost !== !!a.isHost) return b.isHost ? 1 : -1;
			if (!!b.online !== !!a.online) return b.online ? 1 : -1;
			return (a.joinedAt || 0) - (b.joinedAt || 0);
		});
	}

	let activeInfoModalWsId = null;

	function getWorkspaceCollabSnapshot(ws) {
		const mgr = window.KeepLocalCollabManager;
		const displayParkId = ws.collabDisplayParkId || (ws.collabParkId ? String(ws.collabParkId).replace(/^note_/, "") : "");
		const mgrActive = !!(mgr && typeof mgr.isActive === "function" && mgr.isActive());
		const mgrParkId = mgrActive && typeof mgr.getActiveParkId === "function" ? mgr.getActiveParkId() : "";
		const isLiveSession = !!(mgrActive && (
			(displayParkId && mgrParkId === displayParkId) ||
			(ws.id === activeWsId && (ws.isCollab || (mgr.isHost && displayParkId === mgrParkId)))
		));

		let livePeers = [];
		let ydocMembers = [];
		let liveHostName = "";
		let liveStartedAt = null;
		let liveScope = "";
		let liveStrategy = "";

		if (isLiveSession && mgr) {
			if (typeof mgr.getSessionInfoSnapshot === "function") {
				const snap = mgr.getSessionInfoSnapshot() || {};
				livePeers = Array.isArray(snap.livePeers) ? snap.livePeers : [];
				ydocMembers = Array.isArray(snap.members) ? snap.members : [];
				liveHostName = snap.hostName || "";
				liveStartedAt = snap.startedAt || null;
				liveScope = snap.scope || "";
				liveStrategy = snap.strategy || "";
			} else if (typeof mgr.getPeersList === "function") {
				livePeers = mgr.getPeersList();
			}
		}

		const localClientId = mgr?.userMeta?.clientId || "";
		const combinedIncoming = [];
		for (const ym of ydocMembers) {
			combinedIncoming.push({
				...ym,
				online: false,
				isSelf: !!(localClientId && ym.clientId === localClientId)
			});
		}
		for (const p of livePeers) {
			if (!p) continue;
			if (!p.isSelf && p.hasAwareness === false && (!p.clientId || p.name === "Connecting…")) continue;
			combinedIncoming.push({
				clientId: p.clientId || p.peerId || "",
				name: p.name || "Collaborator",
				color: p.color || "#10B981",
				isHost: !!p.isHost,
				joinedAt: p.joinedAt || Date.now(),
				lastSeenAt: Date.now(),
				activeFileName: p.activeFile?.name || "",
				online: true,
				isSelf: !!(p.isSelf || (localClientId && p.clientId === localClientId))
			});
		}

		const members = mergeCollabMembersList(ws.collabMembers || [], combinedIncoming);
		const onlineCount = isLiveSession ? members.filter(m => m.online).length : 0;
		const hostMember = members.find(m => m.isHost);
		const hostName = liveHostName || ws.sharedBy || hostMember?.name || "";
		const scope = liveScope || ws.collabScope || (ws.collabParkId && String(ws.collabParkId).startsWith("note_") ? "note" : "workspace");
		const strategy = liveStrategy || ws.collabStrategy || "";
		const startedAt = liveStartedAt || ws.collabStartedAt || null;
		const joinedAt = ws.collabJoinedAt || ws.createdAt || startedAt || null;
		const lastActiveAt = ws.collabLastActiveAt || ws.lastOpenedAt || ws.createdAt || null;

		return {
			displayParkId,
			isLiveSession,
			hasCollabInfo: !!(ws.isCollab || displayParkId || members.length > 0 || isLiveSession),
			hostName,
			scope,
			strategy,
			startedAt,
			joinedAt,
			lastActiveAt,
			members,
			onlineCount,
			totalMembers: members.length
		};
	}

	function renderWorkspaceInfoModal(ws) {
		const overlay = document.getElementById("wsInfoModalOverlay");
		const iconEl = document.getElementById("wsInfoModalIcon");
		const titleEl = document.getElementById("wsInfoModalTitle");
		const subtitleEl = document.getElementById("wsInfoModalSubtitle");
		const bodyEl = document.getElementById("wsInfoModalBody");
		const openBtn = document.getElementById("wsInfoOpenBtn");
		if (!overlay || !bodyEl || !ws) return;

		const snap = getWorkspaceCollabSnapshot(ws);
		const fileCount = (ws.id === activeWsId && Array.isArray(files)) ? countAllFiles(files) : (ws.fileCount || 0);
		const scopeLabel = snap.scope === "note" ? "Single Note" : "Entire Workspace";

		if (iconEl) {
			iconEl.innerHTML = snap.hasCollabInfo
				? '<i data-lucide="users" size="18"></i>'
				: (ws.folderName ? '<i data-lucide="folder" size="18"></i>' : '<i data-lucide="hard-drive" size="18"></i>');
		}
		if (titleEl) titleEl.textContent = ws.name || "Untitled Workspace";
		if (subtitleEl) {
			if (ws.isCollab) {
				subtitleEl.textContent = snap.isLiveSession
					? `Live Collaboration · ${scopeLabel}`
					: `Shared Workspace · ${scopeLabel}`;
			} else if (snap.hasCollabInfo) {
				subtitleEl.textContent = snap.isLiveSession
					? `Live Hosting · ${scopeLabel}`
					: `${ws.folderName ? `Folder (${ws.folderName})` : "Local Workspace"} · Shared Session`;
			} else {
				subtitleEl.textContent = ws.folderName
					? `Local Disk Folder · ${ws.folderName}`
					: "Local IndexedDB Workspace";
			}
		}

		if (openBtn) {
			const shouldShowOpen = ws.id !== activeWsId || !welcomeScreen.classList.contains("hidden");
			openBtn.classList.toggle("hidden", !shouldShowOpen);
			openBtn.onclick = async () => {
				hideWorkspaceInfoModal();
				await openWorkspace(ws.id);
			};
		}

		let html = "";
		if (snap.hasCollabInfo) {
			const hostDisplay = snap.hostName || "Unknown";
			const parkDisplay = snap.displayParkId || "—";
			const primaryTime = ws.isCollab ? (snap.joinedAt || snap.startedAt) : (snap.startedAt || snap.joinedAt);
			const primaryLabel = ws.isCollab ? "Joined On" : "Session Started";
			let primarySub = primaryTime ? timeAgo(primaryTime) : "Not recorded";
			if (ws.isCollab && snap.startedAt && snap.joinedAt && Math.abs(snap.joinedAt - snap.startedAt) > 5000) {
				primarySub = `Started ${formatDateTime(snap.startedAt)} · ${timeAgo(primaryTime)}`;
			}

			const memberRowsHtml = snap.members.length > 0
				? snap.members.map(m => {
					const nameStr = m.name || "Collaborator";
					const initial = escHtml(nameStr.charAt(0).toUpperCase() || "C");
					const color = /^#[0-9a-fA-F]{3,8}$/.test(m.color || "") ? m.color : "#10B981";
					const metaParts = [];
					if (m.online) {
						metaParts.push("Online now");
					} else if (m.lastSeenAt || m.joinedAt) {
						metaParts.push(`Seen ${timeAgo(m.lastSeenAt || m.joinedAt)}`);
					}
					if (m.activeFileName) {
						metaParts.push(`Editing ${m.activeFileName}`);
					}
					if (m.joinedAt) {
						const t = formatTimeOnly(m.joinedAt);
						if (t) metaParts.push(`Joined ${t}`);
					}
					const roleTags = [
						m.isHost ? '<span class="ws-info-role-tag host">Host</span>' : "",
						m.isSelf ? '<span class="ws-info-role-tag">You</span>' : ""
					].filter(Boolean).join("");

					return `
						<div class="ws-info-member-row">
							<div class="ws-info-member-left">
								<div class="ws-info-member-avatar" style="background: ${color}">${initial}</div>
								<div class="ws-info-member-info">
									<div class="ws-info-member-name">
										<span>${escHtml(nameStr)}</span>
										${roleTags}
									</div>
									<div class="ws-info-member-meta">${escHtml(metaParts.join(" · ") || "Member")}</div>
								</div>
							</div>
							<span class="ws-info-online-dot ${m.online ? "" : "offline"}" title="${m.online ? "Online" : "Offline"}"></span>
						</div>
					`;
				}).join("")
				: `<div class="ws-info-member-row"><div class="ws-info-member-meta">No member activity recorded yet.</div></div>`;

			const countLabel = snap.isLiveSession
				? `${snap.totalMembers} total · ${snap.onlineCount} online`
				: `${snap.totalMembers} member${snap.totalMembers !== 1 ? "s" : ""}`;

			html = `
				<div class="ws-info-grid">
					<div class="ws-info-item">
						<div class="ws-info-label">${ws.isCollab ? "Shared By" : "Host"}</div>
						<div class="ws-info-value">${escHtml(hostDisplay)}</div>
						<div class="ws-info-subvalue">${snap.isLiveSession ? "Active P2P session" : "Session host"}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">Park ID</div>
						<div class="ws-info-value-row">
							<span class="ws-info-value mono" title="${escHtml(parkDisplay)}">${escHtml(parkDisplay)}</span>
							${snap.displayParkId ? `<button type="button" class="ws-info-copy-btn" data-copy="${escHtml(snap.displayParkId)}" onclick="copyWorkspaceInfoValue(this.dataset.copy, this)"><i data-lucide="copy" size="12"></i><span>Copy</span></button>` : ""}
						</div>
						<div class="ws-info-subvalue">${escHtml(scopeLabel)} · ${escHtml(getCollabStrategyLabel(snap.strategy))}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">${primaryLabel}</div>
						<div class="ws-info-value">${escHtml(formatDateTime(primaryTime))}</div>
						<div class="ws-info-subvalue">${escHtml(primarySub)}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">Last Active</div>
						<div class="ws-info-value">${escHtml(formatDateTime(snap.lastActiveAt))}</div>
						<div class="ws-info-subvalue">${fileCount} file${fileCount !== 1 ? "s" : ""} · ${escHtml(timeAgo(snap.lastActiveAt))}</div>
					</div>
				</div>
				<div class="ws-info-members-section">
					<div class="ws-info-members-header">
						<span class="ws-info-members-title">Joined Users</span>
						<span class="ws-info-count-pill" id="wsInfoMemberCountPill">${escHtml(countLabel)}</span>
					</div>
					<div class="ws-info-members-list" id="wsInfoMembersList">
						${memberRowsHtml}
					</div>
				</div>
			`;
		} else {
			const storageTitle = ws.folderName ? "Local Folder" : "Local Storage";
			const storageSub = ws.folderName ? `Disk folder: ${ws.folderName}` : "Saved in browser IndexedDB";
			html = `
				<div class="ws-info-grid">
					<div class="ws-info-item">
						<div class="ws-info-label">Storage</div>
						<div class="ws-info-value">${escHtml(storageTitle)}</div>
						<div class="ws-info-subvalue">${escHtml(storageSub)}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">Files</div>
						<div class="ws-info-value">${fileCount} file${fileCount !== 1 ? "s" : ""}</div>
						<div class="ws-info-subvalue">${ws.id === activeWsId ? "Currently selected" : "Ready to open"}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">Created</div>
						<div class="ws-info-value">${escHtml(formatDateTime(ws.createdAt))}</div>
						<div class="ws-info-subvalue">${escHtml(timeAgo(ws.createdAt))}</div>
					</div>
					<div class="ws-info-item">
						<div class="ws-info-label">Last Opened</div>
						<div class="ws-info-value">${escHtml(formatDateTime(ws.lastOpenedAt || ws.createdAt))}</div>
						<div class="ws-info-subvalue">${escHtml(timeAgo(ws.lastOpenedAt || ws.createdAt))}</div>
					</div>
				</div>
			`;
		}

		bodyEl.innerHTML = html;
		if (window.lucide) window.lucide.createIcons();
	}

	window.showWorkspaceInfo = function (wsId) {
		const ws = workspaces.find(w => w.id === wsId);
		const overlay = document.getElementById("wsInfoModalOverlay");
		if (!ws || !overlay) return;
		activeInfoModalWsId = wsId;
		renderWorkspaceInfoModal(ws);
		overlay.classList.add("active");
	};

	window.hideWorkspaceInfoModal = function () {
		const overlay = document.getElementById("wsInfoModalOverlay");
		if (overlay) overlay.classList.remove("active");
		activeInfoModalWsId = null;
	};

	window.copyWorkspaceInfoValue = function (val, btn) {
		if (!val) return;
		const markCopied = () => {
			if (!btn) return;
			const orig = btn.innerHTML;
			btn.innerHTML = '<i data-lucide="check" size="12"></i><span>Copied</span>';
			if (window.lucide) window.lucide.createIcons();
			setTimeout(() => {
				if (btn.isConnected) {
					btn.innerHTML = orig;
					if (window.lucide) window.lucide.createIcons();
				}
			}, 1500);
		};
		if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
			navigator.clipboard.writeText(val).then(markCopied).catch(() => {
				const ta = document.createElement("textarea");
				ta.value = val;
				ta.style.position = "fixed";
				ta.style.opacity = "0";
				document.body.appendChild(ta);
				ta.select();
				try { document.execCommand("copy"); markCopied(); } catch (_) { }
				ta.remove();
			});
		} else {
			const ta = document.createElement("textarea");
			ta.value = val;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			try { document.execCommand("copy"); markCopied(); } catch (_) { }
			ta.remove();
		}
	};

	function refreshWorkspaceInfoIfOpen(wsId = null) {
		const overlay = document.getElementById("wsInfoModalOverlay");
		if (!overlay || !overlay.classList.contains("active") || !activeInfoModalWsId) return;
		if (wsId && activeInfoModalWsId !== wsId) return;
		const ws = workspaces.find(w => w.id === activeInfoModalWsId);
		if (ws) renderWorkspaceInfoModal(ws);
	}

	document.getElementById("wsInfoModalOverlay")?.addEventListener("click", (e) => {
		if (e.target && e.target.id === "wsInfoModalOverlay") {
			hideWorkspaceInfoModal();
		}
	});

	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			const overlay = document.getElementById("wsInfoModalOverlay");
			if (overlay && overlay.classList.contains("active")) {
				e.preventDefault();
				e.stopImmediatePropagation();
				hideWorkspaceInfoModal();
			}
		}
	});

	// ============================================================
	// WORKSPACE DROPDOWN (GitHub Style)
	// ============================================================
	const wsDropdown = document.getElementById("wsDropdown");
	const wsDropdownList = document.getElementById("wsDropdownList");
	const wsSearchInput = document.getElementById("wsSearchInput");

	window.toggleWsDropdown = function (e) {
		if (e) e.stopPropagation();
		const isHidden = wsDropdown.classList.contains("hidden");
		if (isHidden) {
			renderWsDropdownItems();
			wsDropdown.classList.remove("hidden");
			if (wsSearchInput) {
				wsSearchInput.value = "";
				setTimeout(() => wsSearchInput.focus(), 30);
			}
		} else {
			hideWsDropdown();
		}
	};

	window.hideWsDropdown = function () {
		if (wsDropdown) wsDropdown.classList.add("hidden");
	};

	window.filterWsDropdown = function () {
		const q = wsSearchInput.value.toLowerCase().trim();
		renderWsDropdownItems(q);
	};
	window.filterWorkspaceCards = function () {
		wsCardSearchQuery = document.getElementById("wsCardSearchInput").value.toLowerCase().trim();
		renderWorkspaceCards();
	};
	window.toggleWsCardSearch = function () {
		const input = document.getElementById("wsCardSearchInput");
		if (!input) return;
		const isHidden = input.classList.toggle("hidden");
		if (!isHidden) {
			setTimeout(() => input.focus(), 30);
		} else {
			input.value = "";
			wsCardSearchQuery = "";
			renderWorkspaceCards();
		}
	};

	document.getElementById("wsCardSearchInput")?.addEventListener("keydown", (e) => {
		if (e.key === "Escape") toggleWsCardSearch();
	});

	function renderWsDropdownItems(filter = "") {
		if (!wsDropdownList) return;
		wsDropdownList.innerHTML = "";
		const sorted = [...workspaces].sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
		const filtered = sorted.filter(w => w.name.toLowerCase().includes(filter));

		if (filtered.length === 0) {
			const empty = document.createElement("div");
			empty.className = "ws-dropdown-item";
			empty.style.color = "var(--text-muted)";
			empty.textContent = "No workspaces found";
			wsDropdownList.appendChild(empty);
			return;
		}

		filtered.forEach(ws => {
			const item = document.createElement("div");
			const isActive = ws.id === activeWsId;
			item.className = `ws-dropdown-item${isActive ? " active" : ""}`;
			item.setAttribute("tabindex", "0");
			item.setAttribute("role", "button");

			item.innerHTML = `
				<i data-lucide="${ws.folderName ? 'folder' : 'layers'}" size="14" class="ws-item-icon"></i>
				<span class="ws-item-name">${escHtml(ws.name)}</span>
				${isActive ? '<i data-lucide="check" size="14" class="ws-item-check"></i>' : ''}
			`;

			item.onclick = async (e) => {
				e.stopPropagation();
				hideWsDropdown();
				if (!isActive) {
					await openWorkspace(ws.id);
				}
			};
			item.onkeydown = async (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					item.click();
				}
			};

			wsDropdownList.appendChild(item);
		});

		if (window.lucide) window.lucide.createIcons();
	}

	window.addEventListener("click", (e) => {
		if (wsDropdown && !wsDropdown.contains(e.target) && !e.target.closest("#wsSwitcherBtn")) {
			hideWsDropdown();
		}
	});

	// ============================================================
	// WORKSPACE CRUD
	// ============================================================
	window.createNewWorkspace = function () {
		showInputModal("Workspace name", "My Notes", async (name) => {
			const trimmed = (name || "").trim();
			if (!trimmed) return;
			if (wsNameExists(trimmed)) {
				showAlertModal("Duplicate name", `A workspace named "${trimmed}" already exists. Please choose a different name.`);
				return;
			}
			const ws = {
				id: uid("ws"),
				name: trimmed,
				createdAt: Date.now(),
				lastOpenedAt: Date.now(),
				folderName: null,
				fileCount: 0
			};
			workspaces.push(ws);
			saveWorkspaceMeta();
			await openWorkspace(ws.id);
		});
	};

	async function findWorkspaceByHandle(handle) {
		if (!handle) return null;
		for (const w of workspaces) {
			if (w.folderName) {
				try {
					const storedHandle = await idbGet(`handle_${w.id}`);
					if (storedHandle && typeof handle.isSameEntry === "function") {
						if (await handle.isSameEntry(storedHandle)) {
							return w;
						}
					}
				} catch (e) {
					console.warn("isSameEntry check failed:", e);
				}
			}
		}
		return null;
	}

	async function createNewWorkspaceFromHandle(handle) {
		const ws = {
			id: uid("ws"),
			name: uniqueWsName(handle.name),
			createdAt: Date.now(),
			lastOpenedAt: Date.now(),
			folderName: handle.name,
			fileCount: 0
		};
		workspaces.push(ws);
		saveWorkspaceMeta();

		// Store handle
		await idbSet(`handle_${ws.id}`, handle);
		workspaceHandle = handle;
		fsPermissionGranted = true;

		// Read folder contents
		const readFiles = await readDirectoryHandle(handle);
		files = readFiles;
		ws.fileCount = countAllFiles(files);
		saveWorkspaceMeta();
		saveWsFiles(ws.id);

		await openWorkspace(ws.id, true /* skip file read, already done */);
	}

	window.openFolderWorkspace = async function () {
		if (!supportsFS) {
			if (!isSecure) {
				showAlertModal("Insecure Context", `Folder sync requires a Secure Context (HTTPS or localhost). Please access via http://localhost:${window.location.port || 8000}.`);
			} else {
				showAlertModal("Not supported", "Folder sync requires Chrome, Edge, or Brave.");
			}
			return;
		}
		try {
			const handle = await window.showDirectoryPicker({ mode: "readwrite" });

			// Check if workspaces already exist for this exact folder on disk
			const matchingWorkspaces = [];
			for (const w of workspaces) {
				if (w.folderName) {
					try {
						const storedHandle = await idbGet(`handle_${w.id}`);
						if (storedHandle && typeof handle.isSameEntry === "function") {
							if (await handle.isSameEntry(storedHandle)) {
								matchingWorkspaces.push(w);
							}
						}
					} catch (_) { }
				}
			}

			if (matchingWorkspaces.length > 0) {
				let matchedWs = matchingWorkspaces[0];

				if (matchingWorkspaces.length > 1) {
					const choiceAction = await new Promise(res => {
						showChoiceModal({
							title: "Folder Linked to Multiple Workspaces",
							message: `The folder "${handle.name}" is currently linked to ${matchingWorkspaces.length} workspaces: ${matchingWorkspaces.map(w => `"${w.name}"`).join(" and ")}. Which workspace would you like to open?`,
							choices: [
								...matchingWorkspaces.map((w, idx) => ({
									label: `Open "${w.name}"`,
									description: `Open workspace "${w.name}" with this folder.`,
									action: `open_${w.id}`,
									primary: idx === 0
								})),
								{
									label: `Consolidate to "${matchingWorkspaces[0].name}"`,
									description: `Unlink other duplicate workspaces and keep only "${matchingWorkspaces[0].name}".`,
									action: "consolidate"
								},
								{
									label: "Cancel",
									description: "Do not open this folder.",
									action: "cancel"
								}
							],
							onSelect: act => res(act)
						});
					});

					if (!choiceAction || choiceAction === "cancel") return;

					if (choiceAction === "consolidate") {
						matchedWs = matchingWorkspaces[0];
						for (let i = 1; i < matchingWorkspaces.length; i++) {
							const dup = matchingWorkspaces[i];
							dup.folderName = null;
							await idbDel(`handle_${dup.id}`);
						}
						saveWorkspaceMeta();
					} else if (choiceAction.startsWith("open_")) {
						const chosenId = choiceAction.replace("open_", "");
						matchedWs = matchingWorkspaces.find(w => w.id === chosenId) || matchingWorkspaces[0];
					}
				}

				// Reconnect the handle and read current disk state
				workspaceHandle = handle;
				fsPermissionGranted = true;
				await idbSet(`handle_${matchedWs.id}`, handle);

				// Retrieve any existing in-memory / IDB files for this workspace
				let currentFiles = [];
				try {
					currentFiles = await KeepLocalDB.getFiles(matchedWs.id);
				} catch (_) { }

				// Read physical directory from disk, preserving existing node IDs and open states
				const diskFiles = await readDirectoryHandle(handle, currentFiles);

				// Reconcile disk files with any unsaved/unsynced local files
				let mergedFiles = diskFiles;
				if (currentFiles && currentFiles.length > 0) {
					mergedFiles = mergeFileTrees(diskFiles, currentFiles);
				}

				files = mergedFiles;
				matchedWs.fileCount = countAllFiles(files);
				matchedWs.folderName = handle.name;
				saveWorkspaceMeta();
				saveWsFiles(matchedWs.id);

				await openWorkspace(matchedWs.id, true /* skip file load, already freshly read & merged from disk */);
				return;
			}

			// Check if an existing workspace had this folder name but lost its IndexedDB handle
			const orphanedWs = workspaces.find(w => w.folderName === handle.name);
			if (orphanedWs) {
				const hasStoredHandle = await idbGet(`handle_${orphanedWs.id}`);
				if (!hasStoredHandle) {
					showChoiceModal({
						title: "Reconnect Workspace?",
						message: `A workspace named "${orphanedWs.name}" was previously linked to a folder named "${handle.name}", but its connection handle was lost. Would you like to reconnect it, or create a new workspace?`,
						choices: [
							{
								label: `Reconnect to "${orphanedWs.name}"`,
								description: "Update the existing workspace with this folder.",
								action: "reconnect",
								primary: true
							},
							{
								label: "Create New Workspace",
								description: "Keep the existing workspace separate and create a new one.",
								action: "create"
							},
							{
								label: "Cancel",
								description: "Do not open this folder.",
								action: "cancel"
							}
						],
						onSelect: async (action) => {
							if (action === "reconnect") {
								workspaceHandle = handle;
								fsPermissionGranted = true;
								await idbSet(`handle_${orphanedWs.id}`, handle);

								let currentFiles = [];
								try {
									currentFiles = await KeepLocalDB.getFiles(orphanedWs.id);
								} catch (_) { }

								const readFiles = await readDirectoryHandle(handle, currentFiles);
								let mergedFiles = readFiles;
								if (currentFiles && currentFiles.length > 0) {
									mergedFiles = mergeFileTrees(readFiles, currentFiles);
								}

								files = mergedFiles;
								orphanedWs.fileCount = countAllFiles(files);
								orphanedWs.folderName = handle.name;
								saveWorkspaceMeta();
								saveWsFiles(orphanedWs.id);
								await openWorkspace(orphanedWs.id, true);
							} else if (action === "create") {
								await createNewWorkspaceFromHandle(handle);
							}
						}
					});
					return;
				}
			}

			// Create new workspace from folder
			await createNewWorkspaceFromHandle(handle);
		} catch (err) {
			if (err.name !== "AbortError") showAlertModal("Error", err.message);
		}
	};

	function resolveSafeZipPath(rawPath) {
		return KeepLocalMarkdown ? KeepLocalMarkdown.resolveSafeZipPath(rawPath) : [];
	}

	window.importZipOnWelcome = function () {
		document.getElementById("welcomeImportInput").click();
	};

	window.handleWelcomeImport = async function (event) {
		const file = event.target.files[0];
		if (!file) return;

		try {
			const buffer = await file.arrayBuffer();
			const zip = await JSZip.loadAsync(buffer);
			const importedFiles = [];
			const folders = { "": importedFiles };

			const fileEntries = [];
			zip.forEach((rel, entry) => {
				if (entry.dir) return;
				const normalized = rel.replace(/\\/g, "/");
				fileEntries.push({ path: normalized, entry });
			});

			// Synchronously build folder hierarchy to prevent race conditions (ZIP-01, ZIP-02, AUDIT-12)
			for (const { path } of fileEntries) {
				const parts = resolveSafeZipPath(path);
				const fname = parts.pop();
				if (!fname) continue;
				let arr = importedFiles, curPath = "";
				for (const dir of parts) {
					const fp = curPath ? `${curPath}/${dir}` : dir;
					if (!folders[fp]) {
						let existingFolder = arr.find(n => n.type === "folder" && n.name.toLowerCase() === dir.toLowerCase());
						if (!existingFolder) {
							existingFolder = { id: uid("folder"), name: dir, type: "folder", isOpen: true, children: [] };
							arr.push(existingFolder);
						}
						folders[fp] = existingFolder.children;
					}
					arr = folders[fp];
					curPath = fp;
				}
			}

			// Asynchronously read all file contents
			await Promise.all(fileEntries.map(async ({ path, entry }) => {
				const parts = resolveSafeZipPath(path);
				const fname = parts.pop();
				if (!fname) return;
				const isImg = isImageFile(fname);
				const isDocBin = !isImg && isBinaryDocumentFile(fname);
				const isBin = isImg || isDocBin;
				let content;
				if (isBin) {
					const rawBlob = await entry.async("blob");
					const mime = isImg ? getImageMimeType(fname) : getDocumentMimeType(fname);
					content = rawBlob.type === mime ? rawBlob : new Blob([rawBlob], { type: mime });
				} else {
					content = await entry.async("string");
				}
				const dirPath = parts.join("/");
				const arr = folders[dirPath] || importedFiles;
				const safeName = uniqueNodeName(arr, fname);
				arr.push({
					id: uid("file"),
					name: safeName,
					type: "file",
					content,
					isBinary: isBin,
					mimeType: isImg ? getImageMimeType(fname) : (isDocBin ? getDocumentMimeType(fname) : "text/plain")
				});
			}));

			// Only instantiate and persist workspace after successful load (ZIP-03)
			const wsName = uniqueWsName(file.name.replace(/\.zip$/i, ""));
			const ws = {
				id: uid("ws"),
				name: wsName,
				createdAt: Date.now(),
				lastOpenedAt: Date.now(),
				folderName: null,
				fileCount: countAllFiles(importedFiles)
			};
			workspaces.push(ws);
			files = importedFiles;
			activeWsId = ws.id;
			saveWorkspaceMeta();
			saveWsFiles(ws.id);
			await openWorkspace(ws.id, true);
		} catch (err) {
			console.error("Failed to import ZIP:", err);
			showAlertModal("Import Failed", "The selected file is not a valid ZIP archive: " + (err.message || err));
		} finally {
			event.target.value = "";
		}
	};

	window.renameWorkspace = function (wsId) {
		const ws = workspaces.find(w => w.id === wsId);
		if (!ws) return;
		showInputModal("Rename workspace", ws.name, (name) => {
			const trimmed = (name || "").trim();
			if (!trimmed || trimmed === ws.name) return;
			if (wsNameExists(trimmed, wsId)) {
				showAlertModal("Duplicate name", `A workspace named "${trimmed}" already exists. Please choose a different name.`);
				return;
			}
			ws.name = trimmed;
			saveWorkspaceMeta();
			renderWorkspaceCards();
			if (wsId === activeWsId) {
				if (sidebarWsName) sidebarWsName.textContent = trimmed;
				document.title = `${trimmed} – KeepLocal`;
			}
		});
	};

	window.deleteWorkspace = function (wsId) {
		const ws = workspaces.find(w => w.id === wsId);
		if (!ws) return;
		showConfirmModal(
			"Delete workspace",
			`Delete "${ws.name}"? All files stored in KeepLocal for this workspace will be removed. Files in your system folder are untouched.`,
			(confirmed) => {
				if (!confirmed) return;
				workspaces = workspaces.filter(w => w.id !== wsId);
				deleteWsData(wsId);
				saveWorkspaceMeta();
				if (localStorage.getItem("keeplocal_active_ws_id") === wsId) {
					localStorage.removeItem("keeplocal_active_ws_id");
				}
				if (activeWsId === wsId) {
					activeWsId = null;
					workspaceHandle = null;
					fsPermissionGranted = false;
					files = [];
					selectedId = null;
					openTabs = [];
					editorLoadedFileId = null;
					pendingDeletions = [];
					if (editorInstance) {
						try { editorInstance.destroy(); } catch (_) { }
						editorInstance = null;
					}
					showWelcome();
				}
				renderWorkspaceCards();
			},
			true
		);
	};

	// Open a workspace → switch to editor view
	async function openWorkspace(wsId, skipFileLoad = false) {
		const ws = workspaces.find(w => w.id === wsId);
		if (!ws) {
			showWelcome();
			return;
		}

		try {
			// Save current active workspace before opening the new one
			if (activeWsId && activeWsId !== wsId) {
				await autoSaveCurrentFile();
				saveWsFiles(activeWsId);
				saveWsConfig(activeWsId);
				updateWsMeta(activeWsId, { fileCount: countAllFiles(files) });
				if (typeof attachmentBlobUrlMap !== "undefined") {
					attachmentBlobUrlMap.forEach(url => URL.revokeObjectURL(url));
					attachmentBlobUrlMap.clear();
				}
				if (window.KeepLocalViewer?.clearViewer) {
					window.KeepLocalViewer.clearViewer();
				}
			}

			activeWsId = wsId;
			ws.lastOpenedAt = Date.now();
			saveWorkspaceMeta();

			// Load config for this workspace
			await loadWsConfig(wsId);
			await loadWsDeletions(wsId);

			// Load files (unless already in memory from folder read)
			if (!skipFileLoad) {
				await loadWsFiles(wsId);
			}

			// Try to restore folder handle from IDB
			workspaceHandle = null;
			fsPermissionGranted = false;
			if (supportsFS && ws.folderName) {
				try {
					const h = await idbGet(`handle_${wsId}`);
					if (h) {
						workspaceHandle = h;
						const perm = await h.queryPermission({ mode: "readwrite" });
						fsPermissionGranted = (perm === "granted");
					}
				} catch (e) { console.warn("Could not restore handle:", e); }
			}

			// If workspace is linked to a directory with granted permission but in-memory files are empty, auto-populate from disk
			if (workspaceHandle && fsPermissionGranted && (!files || files.length === 0)) {
				try {
					const diskFiles = await readDirectoryHandle(workspaceHandle);
					if (diskFiles && diskFiles.length > 0) {
						files = diskFiles;
						ws.fileCount = countAllFiles(files);
						saveWorkspaceMeta();
						saveWsFiles(wsId);
					}
				} catch (readErr) {
					console.warn("[KeepLocal] Error auto-populating empty workspace from disk:", readErr);
				}
			}

			// Validate selectedId
			if (selectedId && !findNode(files, selectedId)) selectedId = null;

			// If no selectedId, but openTabs has valid files, select the first valid tab
			if (!selectedId && openTabs.length > 0) {
				const validTab = openTabs.find(tid => {
					const n = findNode(files, tid);
					return n && n.type === "file";
				});
				if (validTab) selectedId = validTab;
			}
			selectedTreeId = selectedId;
			explorerRootSelected = false;

			// Save active workspace ID so page reload returns here directly
			try {
				localStorage.setItem("keeplocal_active_ws_id", wsId);
			} catch (e) {
				handleStorageError(e, "openWorkspace");
			}

			// Switch views
			document.documentElement.classList.remove("kl-boot-editor");
			welcomeScreen.classList.add("hidden");
			appShell.classList.remove("hidden");
			document.title = `${ws.name} – KeepLocal`;

			// Update hash route if needed
			if (window.location.hash !== `#/workspace/${wsId}`) {
				try { history.replaceState(null, "", `#/workspace/${wsId}`); } catch (_) { }
			}

			// Update UI
			sidebarWsName.textContent = ws.name;
			applyConfig();
			updateEditorModeUI();
			initWorkspaceButton();
			updateFolderUI();
			render();
			await loadFile();
			checkStorageQuota();

			if (window.lucide) window.lucide.createIcons();
		} catch (err) {
			console.error("[KeepLocal] Error opening workspace:", err);
			try {
				localStorage.removeItem("keeplocal_active_ws_id");
			} catch (_) { }
			activeWsId = null;
			showWelcome();
			showAlertModal(
				"Workspace Error",
				`There was a problem loading workspace "${ws.name}". The workspace manager has been opened so you can choose another workspace, export a backup, or manage your notes.`
			);
		}
	}

	window.goHome = async function () {
		// Save current state before going home
		if (activeWsId) {
			await autoSaveCurrentFile();
			saveWsFiles(activeWsId);
			saveWsConfig(activeWsId);
			// update file count
			updateWsMeta(activeWsId, { fileCount: countAllFiles(files) });
		}
		try {
			localStorage.removeItem("keeplocal_active_ws_id");
			if (window.location.hash !== "#/workspaces") {
				history.pushState(null, "", "#/workspaces");
			}
		} catch (_) { }
		activeWsId = null;
		workspaceHandle = null;
		fsPermissionGranted = false;
		files = [];
		selectedId = null;
		openTabs = [];
		editorLoadedFileId = null;
		pendingDeletions = [];
		// Destroy editor instance to avoid memory leak
		if (editorInstance) {
			try { editorInstance.destroy(); } catch (_) { }
			editorInstance = null;
		}
		showWelcome();
	};

	async function autoSaveCurrentFile(targetId = null) {
		clearTimeout(editorSaveTimer);
		editorSaveTimer = null;
		if (isInitEditor) return;
		const idToSave = targetId || editorLoadedFileId || selectedId;
		if (!idToSave) return;
		const f = findNode(files, idToSave);
		if (!f || f.type !== "file") return;
		if (isImageFile(f.name) || isBinaryDocumentFile(f.name) || f.isBinary) return; // Binary attachments are not overwritten by text editor
		const isMarkdown = isMarkdownFile(f.name);
		if (editorMode === "block" && isMarkdown && editorInstance) {
			try {
				const d = await saveEditorBlocks(editorInstance);
				f.content = blocksToText(d);
				if (editorTextarea) editorTextarea.value = f.content;
			} catch (_) { }
		} else if (editorTextarea) {
			f.content = editorTextarea.value;
		}
		persistCurrent();
		if (workspaceHandle) {
			await syncWorkspace();
		}
	}

	// ============================================================
	// APPLY CONFIG
	// ============================================================
	function applyConfig() {
		document.body.setAttribute("data-theme", theme);

		const prismLink = document.getElementById("prismTheme");

		if (prismLink) {
			prismLink.href = theme === "dark"
				? "https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/themes/prism-tomorrow.min.css"
				: "https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/themes/prism.min.css";
		}

		const themeButton = document.getElementById("themeToggle");
		const welcomeThemeButton = document.getElementById("welcomeThemeToggle");
		const themeIconHtml = `
            <i data-lucide="${theme === "dark" ? "sun" : "moon"}" size="16"></i>
        `;

		if (themeButton) {
			themeButton.innerHTML = themeIconHtml;
		}
		if (welcomeThemeButton) {
			welcomeThemeButton.innerHTML = themeIconHtml;
		}
		if ((themeButton || welcomeThemeButton) && window.lucide) {
			window.lucide.createIcons();
		}

		// ============================================
		// FONT SIZE
		// ============================================

		// Main editor font-size variable
		document.documentElement.style.setProperty(
			"--editor-font-size",
			`${fontSize}px`
		);

		// Raw editor
		if (editorTextarea) {
			editorTextarea.style.fontSize = `${fontSize}px`;
		}

		// Line numbers
		if (lineNumbersEl) {
			const lineHeight = fontSize * 1.5385;
			const lnFontSize = Math.max(11, fontSize - 1);

			lineNumbersEl.style.fontSize = `${lnFontSize}px`;
			lineNumbersEl.style.lineHeight = `${lineHeight}px`;

			lineNumbersEl.querySelectorAll("div").forEach((line) => {
				line.style.height = `${lineHeight}px`;
				line.style.lineHeight = `${lineHeight}px`;
				line.style.fontSize = `${lnFontSize}px`;
			});
		}
		// Code highlighting
		const codeHighlightPre =
			document.getElementById("codeHighlightPre");

		const codeHighlightContent =
			document.getElementById("codeHighlightContent");

		if (codeHighlightPre) {
			codeHighlightPre.style.fontSize = `${fontSize}px`;
		}

		if (codeHighlightContent) {
			codeHighlightContent.style.fontSize = `${fontSize}px`;
		}

		// Editor.js
		if (editorjsWrapper) {
			editorjsWrapper.style.setProperty(
				"--editor-font-size",
				`${fontSize}px`
			);

			editorjsWrapper.style.setProperty(
				"font-size",
				`${fontSize}px`,
				"important"
			);

			// Editor.js creates these elements dynamically (headings scale via CSS calc)
			editorjsWrapper
				.querySelectorAll(
					".ce-paragraph, .cdx-block:not(.ce-header), .ce-code__textarea, " +
					".cdx-quote, .cdx-list, .cdx-checklist, .tc-cell"
				)
				.forEach(el => {
					el.style.setProperty(
						"font-size",
						`${fontSize}px`,
						"important"
					);
				});
		}

		applyWordWrapUI();
	}

	function updateEditorModeUI() {
		const f = selectedId ? findNode(files, selectedId) : null;
		const hasFile = !!(f && f.type === "file");
		const isImg = hasFile && isImageFile(f.name);
		const isDoc = hasFile && isActiveDocumentView(f);
		const isMarkdown = hasFile && !isImg && !isDoc && isMarkdownFile(f.name);
		const isCsv = hasFile && !isImg && !f.isBinary && getDocumentCategory(f.name) === "spreadsheet";
		const csvBtn = document.getElementById("csvPreviewBtn");
		if (csvBtn) {
			csvBtn.classList.toggle("hidden", !isCsv || isDoc);
		}

		if (modeSwitchGroup) {
			if (isMarkdown) {
				modeSwitchGroup.classList.remove("hidden");
			} else {
				modeSwitchGroup.classList.add("hidden");
			}
		}

		if (textControlsGroup) {
			if (hasFile && !isImg && !isDoc) {
				textControlsGroup.classList.remove("hidden");
			} else {
				textControlsGroup.classList.add("hidden");
			}
		}

		if (isImg || isDoc) return;

		if (editorMode === "block") {
			modeBlockBtn?.classList.add("active");
			modePlainBtn?.classList.remove("active");
			if (hasFile && isMarkdown) {
				editorjsWrapper?.classList.remove("hidden");
				plainWrapper?.classList.add("hidden");
				if (editorStatusSpan) editorStatusSpan.textContent = "Block Mode";
			} else if (hasFile) {
				plainWrapper?.classList.remove("hidden");
				editorjsWrapper?.classList.add("hidden");
				if (editorStatusSpan) editorStatusSpan.textContent = "Raw Text";
			}
		} else {
			modePlainBtn?.classList.add("active");
			modeBlockBtn?.classList.remove("active");
			if (hasFile) {
				plainWrapper?.classList.remove("hidden");
				editorjsWrapper?.classList.add("hidden");
				if (editorStatusSpan) editorStatusSpan.textContent = "Raw Text";
			}
		}
	}

	function updateFolderUI() {
		const wsFolderLabel = document.getElementById("sidebarWsFolder");

		// Browser doesn't support folder sync at all — leave the
		// "unsupported browser" state from initWorkspaceButton() alone.
		if (!supportsFS) {
			if (wsFolderLabel) {
				wsFolderLabel.textContent = "Local storage";
				wsFolderLabel.classList.remove("has-folder");
			}
			if (wsStatusBadge) {
				wsStatusBadge.textContent = "No folder";
				wsStatusBadge.classList.remove("connected");
			}
			if (window.lucide) window.lucide.createIcons();
			return;
		}

		if (workspaceHandle) {
			if (wsFolderLabel) {
				wsFolderLabel.textContent = fsPermissionGranted
					? workspaceHandle.name
					: `${workspaceHandle.name} (not authorized)`;
				wsFolderLabel.classList.add("has-folder");
			}
			if (wsStatusBadge) {
				if (fsPermissionGranted) {
					wsStatusBadge.textContent = workspaceHandle.name;
					wsStatusBadge.className = "ws-status-badge connected";
					wsStatusBadge.title = `Synced with folder "${workspaceHandle.name}"`;
					wsStatusBadge.onclick = null;
				} else {
					wsStatusBadge.textContent = `Authorize "${workspaceHandle.name}"`;
					wsStatusBadge.className = "ws-status-badge needs-permission";
					wsStatusBadge.title = `Click to re-authorize disk sync with "${workspaceHandle.name}"`;
					wsStatusBadge.onclick = () => requestReauthorization();
				}
			}
			if (saveWorkspaceBtn) {
				if (fsPermissionGranted) {
					saveWorkspaceBtn.innerHTML = '<i data-lucide="hard-drive" size="14"></i> <span>Change Folder</span>';
					saveWorkspaceBtn.title = `Currently synced with "${workspaceHandle.name}" — click to connect a different folder`;
					saveWorkspaceBtn.onclick = () => saveWorkspace();
				} else {
					saveWorkspaceBtn.innerHTML = '<i data-lucide="shield-alert" size="14"></i> <span>Re-authorize Folder</span>';
					saveWorkspaceBtn.title = `Click to grant permission to sync with "${workspaceHandle.name}"`;
					saveWorkspaceBtn.onclick = () => requestReauthorization();
				}
			}
		} else {
			if (wsFolderLabel) {
				wsFolderLabel.textContent = "Local storage";
				wsFolderLabel.classList.remove("has-folder");
			}
			if (wsStatusBadge) {
				wsStatusBadge.textContent = "No folder";
				wsStatusBadge.classList.remove("connected");
			}
			if (saveWorkspaceBtn) {
				saveWorkspaceBtn.innerHTML = '<i data-lucide="hard-drive" size="14"></i> <span>Connect Folder</span>';
				saveWorkspaceBtn.title = "Connect a local folder to sync files";
			}
		}
		checkStorageQuota();
		if (window.lucide) window.lucide.createIcons();
	}

	window.requestReauthorization = async function () {
		if (!workspaceHandle) return;
		try {
			const perm = await workspaceHandle.requestPermission({ mode: "readwrite" });
			if (perm === "granted") {
				fsPermissionGranted = true;
				updateFolderUI();

				// If in-memory files are empty, auto-populate from disk
				if (!files || files.length === 0) {
					try {
						const diskFiles = await readDirectoryHandle(workspaceHandle);
						if (diskFiles && diskFiles.length > 0) {
							files = diskFiles;
							if (activeWsId) {
								updateWsMeta(activeWsId, { fileCount: countAllFiles(files) });
								saveWsFiles(activeWsId);
							}
							render();
							await loadFile();
						}
					} catch (readErr) {
						console.warn("[KeepLocal] Error reading disk files after reauthorization:", readErr);
					}
				}

				await syncWorkspace(true);
			} else {
				showAlertModal(
					"Permission Required",
					`Permission to access folder "${workspaceHandle.name}" was not granted. Notes will only be saved in browser storage until access is granted.`
				);
			}
		} catch (err) {
			showAlertModal("Authorization Error", err.message);
		}
	};

	function initWorkspaceButton() {
		if (!supportsFS) {
			saveWorkspaceBtn.disabled = true;
			saveWorkspaceBtn.classList.add("disabled");
			saveWorkspaceBtn.title = !isSecure ? "Folder sync requires a Secure Context (localhost/HTTPS)" : "Folder sync requires Chrome, Edge, or Brave";
			if (browserSupportMsg) {
				browserSupportMsg.classList.remove("hidden");
				if (!isSecure) {
					browserSupportMsg.innerHTML = `<i data-lucide="alert-triangle" size="12"></i><span>Folder sync requires a Secure Context. Access via <a href="http://localhost:${window.location.port || 8000}" style="color:var(--accent-color);text-decoration:underline;">localhost</a>.</span>`;
					if (window.lucide) window.lucide.createIcons();
				}
			}
		}
	}

	// ============================================================
	// HELPERS
	// ============================================================
	function findNode(nodes, id) {
		for (const n of nodes) {
			if (n.id === id) return n;
			if (n.children) { const f = findNode(n.children, id); if (f) return f; }
		}
		return null;
	}
	function findParent(nodes, id, p = null) {
		for (const n of nodes) {
			if (n.id === id) return p;
			if (n.children) { const f = findParent(n.children, id, n); if (f) return f; }
		}
		return null;
	}
	function findFirstFile(nodes) {
		for (const n of nodes) {
			if (n.type === "file") return n;
			if (n.children) { const f = findFirstFile(n.children); if (f) return f; }
		}
		return null;
	}
	function getPath(id) {
		const path = [];
		const search = (nodes) => {
			for (const n of nodes) {
				if (n.id === id) { path.push(n); return true; }
				if (n.children && search(n.children)) { path.unshift(n); return true; }
			}
			return false;
		};
		search(files);
		return path;
	}

	function findNodeByPath(nodes, targetPath) {
		const search = (items, curPath = "") => {
			for (const item of items) {
				const p = curPath ? `${curPath}/${item.name}` : item.name;
				if (p === targetPath) return item;
				if (item.children) {
					const found = search(item.children, p);
					if (found) return found;
				}
			}
			return null;
		};
		return search(nodes);
	}
	function nameExistsInArray(arr, name, excludeId = null) {
		return arr.some(n => n.name.toLowerCase() === name.toLowerCase() && n.id !== excludeId);
	}

	function uniqueNodeName(arr, name, excludeId = null) {
		if (!nameExistsInArray(arr, name, excludeId)) return name;
		const dot = name.lastIndexOf(".");
		const base = dot > 0 ? name.slice(0, dot) : name;
		const ext = dot > 0 ? name.slice(dot) : "";
		let c = 1;
		let newName = `${base} (${c})${ext}`;
		while (nameExistsInArray(arr, newName, excludeId)) {
			c++;
			newName = `${base} (${c})${ext}`;
		}
		return newName;
	}

	function wsNameExists(name, excludeId = null) {
		return workspaces.some(w => w.name.toLowerCase() === name.toLowerCase() && w.id !== excludeId);
	}
	function uniqueWsName(base) {
		let name = base, i = 2;
		while (wsNameExists(name)) name = `${base} (${i++})`;
		return name;
	}
	function countAllFiles(nodes) {
		let c = 0;
		for (const n of nodes) {
			if (n.type === "file") c++;
			else if (n.children) c += countAllFiles(n.children);
		}
		return c;
	}
	function flattenNodes(nodes, out = []) {
		for (const n of nodes) { out.push(n); if (n.children) flattenNodes(n.children, out); }
		return out;
	}

	// ============================================================
	// ATTACHMENTS & IMAGE MANAGEMENT
	// ============================================================
	const attachmentBlobUrlMap = new Map();
	if (typeof window !== "undefined") {
		window.attachmentBlobUrlMap = attachmentBlobUrlMap;
	}

	function resolveAttachmentUrl(url) {
		if (!url || typeof url !== "string") return "";
		const trimmed = url.trim();
		if (/^(?:https?:\/\/|data:|blob:)/i.test(trimmed)) {
			// If it's a data or blob URL, return directly
			if (!/^https?:\/\//i.test(trimmed)) {
				return trimmed;
			}
			// If it's an HTTP/HTTPS URL, check if it points to an attachments path and exists locally
			const attMatch = trimmed.match(/\/attachments\/([^/?#]+)/i);
			if (attMatch) {
				const leaf = decodeURIComponent(attMatch[1]);
				if (attachmentBlobUrlMap.has(leaf)) return attachmentBlobUrlMap.get(leaf);
				if (attachmentBlobUrlMap.has(`attachments/${leaf}`)) return attachmentBlobUrlMap.get(`attachments/${leaf}`);
				const attachmentsFolder = files.find(n => n.type === "folder" && n.name.toLowerCase() === "attachments");
				const found = attachmentsFolder?.children?.some(c => c.name.toLowerCase() === leaf.toLowerCase());
				if (!found) {
					return trimmed;
				}
				// If found locally in attachments, fall through so it gets resolved and cached below
			} else {
				return trimmed;
			}
		}

		if (attachmentBlobUrlMap.has(trimmed)) {
			return attachmentBlobUrlMap.get(trimmed);
		}

		const cleanPath = trimmed.replace(/^(\.\/|\/)/, "");
		if (attachmentBlobUrlMap.has(cleanPath)) {
			return attachmentBlobUrlMap.get(cleanPath);
		}
		try {
			const decPath = decodeURIComponent(cleanPath);
			if (attachmentBlobUrlMap.has(decPath)) {
				return attachmentBlobUrlMap.get(decPath);
			}
		} catch (_) { }

		const parts = cleanPath.split("/").map(p => {
			try { return decodeURIComponent(p); } catch (_) { return p; }
		});
		const targetFilename = (parts[parts.length - 1] || "").split("?")[0].split("#")[0];
		if (!targetFilename) return "";

		if (attachmentBlobUrlMap.has(targetFilename)) {
			return attachmentBlobUrlMap.get(targetFilename);
		}

		let targetNode = null;
		const attachmentsFolder = files.find(n => n.type === "folder" && n.name.toLowerCase() === "attachments");
		if (attachmentsFolder && attachmentsFolder.children) {
			targetNode = attachmentsFolder.children.find(n => n.type === "file" && n.name.toLowerCase() === targetFilename.toLowerCase());
		}
		if (!targetNode) {
			const allNodes = flattenNodes(files);
			targetNode = allNodes.find(n => n.type === "file" && n.name.toLowerCase() === targetFilename.toLowerCase());
		}

		if (targetNode) {
			if (targetNode.content instanceof Blob) {
				let existing = attachmentBlobUrlMap.get(targetNode.id);
				if (!existing) {
					existing = URL.createObjectURL(targetNode.content);
					attachmentBlobUrlMap.set(targetNode.id, existing);
					attachmentBlobUrlMap.set(`attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(`./attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(`/attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(targetNode.name, existing);
				}
				attachmentBlobUrlMap.set(trimmed, existing);
				return existing;
			} else if (typeof targetNode.content === "string") {
				if (targetNode.content.startsWith("data:image/")) {
					return targetNode.content;
				} else if (targetNode.content) {
					const dataUrl = `data:${targetNode.mimeType || getImageMimeType(targetNode.name)};base64,${targetNode.content}`;
					attachmentBlobUrlMap.set(targetNode.id, dataUrl);
					attachmentBlobUrlMap.set(`attachments/${targetNode.name}`, dataUrl);
					attachmentBlobUrlMap.set(`./attachments/${targetNode.name}`, dataUrl);
					attachmentBlobUrlMap.set(targetNode.name, dataUrl);
					attachmentBlobUrlMap.set(trimmed, dataUrl);
					return dataUrl;
				}
			} else if (targetNode.content instanceof ArrayBuffer || (targetNode.content && targetNode.content.buffer instanceof ArrayBuffer)) {
				let existing = attachmentBlobUrlMap.get(targetNode.id);
				if (!existing) {
					const blob = new Blob([targetNode.content], { type: targetNode.mimeType || getImageMimeType(targetNode.name) });
					existing = URL.createObjectURL(blob);
					attachmentBlobUrlMap.set(targetNode.id, existing);
					attachmentBlobUrlMap.set(`attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(`./attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(`/attachments/${targetNode.name}`, existing);
					attachmentBlobUrlMap.set(targetNode.name, existing);
				}
				attachmentBlobUrlMap.set(trimmed, existing);
				return existing;
			}
		}

		return "";
	}
	if (typeof window !== "undefined") {
		window.resolveAttachmentUrl = resolveAttachmentUrl;
	}

	async function imageToWebpBlob(source, quality = 0.82, maxWidth = 1920, maxHeight = 1920) {
		if (source instanceof Blob && source.type === "image/svg+xml") {
			return { blob: source, ext: "svg", mimeType: "image/svg+xml" };
		}
		if (typeof source === "string" && source.startsWith("data:image/svg+xml")) {
			const parts = source.split(",");
			const decoded = decodeURIComponent(parts[1] || "");
			const blob = new Blob([decoded], { type: "image/svg+xml" });
			return { blob, ext: "svg", mimeType: "image/svg+xml" };
		}

		return new Promise((resolve) => {
			let srcUrl = "";
			let isObjUrl = false;
			if (source instanceof Blob) {
				srcUrl = URL.createObjectURL(source);
				isObjUrl = true;
			} else if (typeof source === "string") {
				srcUrl = source;
			}

			const img = new Image();
			img.onload = () => {
				if (isObjUrl) URL.revokeObjectURL(srcUrl);
				let { width, height } = img;
				if (width > maxWidth || height > maxHeight) {
					const ratio = Math.min(maxWidth / width, maxHeight / height);
					width = Math.round(width * ratio);
					height = Math.round(height * ratio);
				}
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, width);
				canvas.height = Math.max(1, height);
				const ctx = canvas.getContext("2d");
				ctx.drawImage(img, 0, 0, width, height);

				canvas.toBlob((blob) => {
					if (blob) {
						resolve({ blob, ext: "webp", mimeType: "image/webp" });
					} else {
						canvas.toBlob((fallbackBlob) => {
							resolve({
								blob: fallbackBlob || (source instanceof Blob ? source : new Blob([])),
								ext: fallbackBlob?.type === "image/png" ? "png" : "jpeg",
								mimeType: fallbackBlob?.type || "image/jpeg"
							});
						}, "image/jpeg", quality);
					}
				}, "image/webp", quality);
			};
			img.onerror = () => {
				if (isObjUrl) URL.revokeObjectURL(srcUrl);
				if (source instanceof Blob) {
					const ext = source.type.split("/")[1] || "png";
					resolve({ blob: source, ext, mimeType: source.type });
				} else {
					resolve({ blob: new Blob([]), ext: "png", mimeType: "image/png" });
				}
			};
			img.src = srcUrl;
		});
	}

	function getOrCreateAttachmentsFolder() {
		let folder = files.find(n => n.type === "folder" && n.name.toLowerCase() === "attachments");
		if (!folder) {
			folder = {
				id: uid("folder"),
				name: "attachments",
				type: "folder",
				isOpen: true,
				children: []
			};
			files.push(folder);
		}
		return folder;
	}

	async function saveImageToAttachments(fileOrDataUrl, preferredName = "") {
		const { blob, ext, mimeType } = await imageToWebpBlob(fileOrDataUrl);
		const folder = getOrCreateAttachmentsFolder();

		// Content-hash deduplication: check if an identical image already exists in attachments
		let incomingHash = "";
		if (blob && blob.size > 0 && Array.isArray(folder.children)) {
			incomingHash = await KeepLocalMarkdown.computeBlobHash(blob);
			for (const child of folder.children) {
				if (child.type === "file" && child.content) {
					const childSize = child.content.size ?? child.content.byteLength ?? child.size ?? 0;
					if (childSize === blob.size) {
						let isMatch = false;
						if (incomingHash && child._hash) {
							isMatch = (incomingHash === child._hash);
						} else if (incomingHash) {
							child._hash = await KeepLocalMarkdown.computeBlobHash(child.content);
							isMatch = (incomingHash === child._hash);
						} else {
							isMatch = await KeepLocalMarkdown.areBlobsEqual(child.content, blob);
						}

						if (isMatch) {
							// Ensure blob URL is cached for this existing attachment
							if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
								if (!attachmentBlobUrlMap.has(child.id) || !attachmentBlobUrlMap.has(`attachments/${child.name}`)) {
									try {
										const blobUrl = URL.createObjectURL(child.content instanceof Blob ? child.content : blob);
										attachmentBlobUrlMap.set(child.id, blobUrl);
										attachmentBlobUrlMap.set(`attachments/${child.name}`, blobUrl);
										attachmentBlobUrlMap.set(`./attachments/${child.name}`, blobUrl);
										attachmentBlobUrlMap.set(child.name, blobUrl);
									} catch (_) { }
								}
							}
							if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive()) {
								window.KeepLocalCollabManager.shareAttachment(child, `attachments/${child.name}`);
							}
							return `attachments/${child.name}`;
						}
					}
				}
			}
		}

		const now = new Date();
		const pad = (n) => String(n).padStart(2, "0");
		const dateStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

		let baseName = preferredName ? preferredName.replace(/\.[^.]+$/, "") : `image_${dateStr}`;
		baseName = baseName.replace(/[/\\:*?"<>|]/g, "_").trim() || `image_${dateStr}`;
		const filename = `${baseName}.${ext}`;

		const safeName = uniqueNodeName(folder.children, filename);

		const fileNode = {
			id: uid("file"),
			name: safeName,
			type: "file",
			isBinary: true,
			mimeType: mimeType || "image/webp",
			content: blob,
			size: blob.size,
			_diskContent: null,
			_hash: incomingHash || null
		};

		folder.children.push(fileNode);

		if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
			try {
				const blobUrl = URL.createObjectURL(blob);
				attachmentBlobUrlMap.set(fileNode.id, blobUrl);
				attachmentBlobUrlMap.set(`attachments/${safeName}`, blobUrl);
				attachmentBlobUrlMap.set(`./attachments/${safeName}`, blobUrl);
				attachmentBlobUrlMap.set(safeName, blobUrl);
			} catch (_) { }
		}

		persistCurrent();
		render();
		if (workspaceHandle) {
			syncWorkspace();
		}
		if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive()) {
			window.KeepLocalCollabManager.shareAttachment(fileNode, `attachments/${safeName}`);
		}

		return `attachments/${safeName}`;
	}
	if (typeof window !== "undefined") {
		window.saveImageToAttachments = saveImageToAttachments;
	}

	async function fetchAndSaveImageAttachment(url, preferredName = "") {
		if (!url || typeof url !== "string") return "";
		const trimmed = url.trim();

		// If it's a data URL, delegate directly to saveImageToAttachments
		if (trimmed.startsWith("data:image/")) {
			return await saveImageToAttachments(trimmed, preferredName);
		}

		// If it's already a relative attachments path or blob url
		if (trimmed.startsWith("attachments/") || trimmed.startsWith("./attachments/") || trimmed.startsWith("blob:")) {
			return trimmed;
		}

		// Check if it points to an attachments path (e.g. http://host:port/attachments/pic.webp)
		const attMatch = trimmed.match(/\/attachments\/([^/?#]+)/i);
		if (attMatch) {
			const leaf = decodeURIComponent(attMatch[1]);
			const attachmentsFolder = files.find(n => n.type === "folder" && n.name.toLowerCase() === "attachments");
			const existing = attachmentsFolder?.children?.find(n => n.type === "file" && n.name.toLowerCase() === leaf.toLowerCase());
			if (existing) {
				return `attachments/${existing.name}`;
			}
		}

		if (!/^https?:\/\//i.test(trimmed)) {
			return trimmed;
		}

		// Attempt to fetch remote image and convert it to a local attachment
		const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
		const timeoutId = controller ? setTimeout(() => controller.abort(), 6000) : null;
		try {
			const res = await fetch(trimmed, {
				mode: "cors",
				signal: controller?.signal
			});
			if (timeoutId) clearTimeout(timeoutId);
			if (res.ok) {
				const blob = await res.blob();
				if (blob && blob.size > 0) {
					const isImg = blob.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i.test(trimmed);
					if (isImg) {
						if (!preferredName) {
							try {
								const u = new URL(trimmed);
								const leaf = u.pathname.split("/").pop() || "";
								if (leaf && /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i.test(leaf)) {
									preferredName = decodeURIComponent(leaf);
								}
							} catch (_) { }
						}
						return await saveImageToAttachments(blob, preferredName);
					}
				}
			}
		} catch (err) {
			if (timeoutId) clearTimeout(timeoutId);
			console.warn("[KeepLocal] fetchAndSaveImageAttachment could not fetch image, preserving URL:", trimmed, err);
		}
		return trimmed;
	}
	if (typeof window !== "undefined") {
		window.fetchAndSaveImageAttachment = fetchAndSaveImageAttachment;
	}

	function loadImageInViewer(file) {
		const imgEl = document.getElementById("imageViewerImg");
		const infoEl = document.getElementById("imageViewerInfo");
		const copyBtn = document.getElementById("imageViewerCopyBtn");
		const downloadBtn = document.getElementById("imageViewerDownloadBtn");
		if (!imgEl) return;

		let srcUrl = "";
		let blobToUse = null;

		if (file.content instanceof Blob) {
			blobToUse = file.content;
			srcUrl = resolveAttachmentUrl(file.name);
			if (!srcUrl) {
				srcUrl = URL.createObjectURL(file.content);
				attachmentBlobUrlMap.set(file.id, srcUrl);
				attachmentBlobUrlMap.set(`attachments/${file.name}`, srcUrl);
				attachmentBlobUrlMap.set(`./attachments/${file.name}`, srcUrl);
				attachmentBlobUrlMap.set(file.name, srcUrl);
			}
		} else if (typeof file.content === "string") {
			if (file.content.startsWith("data:image/")) {
				srcUrl = file.content;
			} else if (file.content) {
				srcUrl = resolveAttachmentUrl(file.name) || resolveAttachmentUrl(file.content) || `data:${file.mimeType || getImageMimeType(file.name)};base64,${file.content}`;
			}
		} else if (file.content instanceof ArrayBuffer || (file.content && file.content.buffer instanceof ArrayBuffer)) {
			blobToUse = new Blob([file.content], { type: file.mimeType || getImageMimeType(file.name) });
			srcUrl = resolveAttachmentUrl(file.name);
			if (!srcUrl) {
				srcUrl = URL.createObjectURL(blobToUse);
				attachmentBlobUrlMap.set(file.id, srcUrl);
				attachmentBlobUrlMap.set(`attachments/${file.name}`, srcUrl);
				attachmentBlobUrlMap.set(`./attachments/${file.name}`, srcUrl);
				attachmentBlobUrlMap.set(file.name, srcUrl);
			}
		}

		imgEl.src = srcUrl;

		const formatBytes = (bytes) => {
			if (!bytes || bytes <= 0) return "";
			const k = 1024;
			const sizes = ["B", "KB", "MB"];
			const i = Math.floor(Math.log(bytes) / Math.log(k));
			return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
		};

		const updateMeta = () => {
			const sizeStr = blobToUse ? formatBytes(blobToUse.size) : (file.size ? formatBytes(file.size) : "");
			const dims = (imgEl.naturalWidth && imgEl.naturalHeight) ? `${imgEl.naturalWidth} × ${imgEl.naturalHeight}` : "";
			const metaParts = [file.name];
			if (dims) metaParts.push(dims);
			if (sizeStr) metaParts.push(sizeStr);
			if (infoEl) infoEl.textContent = metaParts.join(" • ");
			if (cursorPosSpan) cursorPosSpan.textContent = dims || file.name;
		};

		imgEl.onload = updateMeta;
		updateMeta();

		if (copyBtn) {
			copyBtn.onclick = () => {
				const pathNodes = getPath(file.id);
				let relPath = `attachments/${file.name}`;
				if (pathNodes && pathNodes.length > 1) {
					relPath = pathNodes.map(n => n.name).slice(1).join("/");
				}
				const mdLink = `![${file.name}](${relPath})`;
				navigator.clipboard.writeText(mdLink).then(() => {
					const orig = copyBtn.innerHTML;
					copyBtn.innerHTML = `<i data-lucide="check" size="14"></i> <span>Copied!</span>`;
					if (window.lucide) window.lucide.createIcons();
					setTimeout(() => {
						copyBtn.innerHTML = orig;
						if (window.lucide) window.lucide.createIcons();
					}, 1500);
				}).catch(() => {
					showAlertModal("Copy Link", mdLink);
				});
			};
		}

		if (downloadBtn) {
			downloadBtn.onclick = () => {
				if (blobToUse) {
					downloadBlob(blobToUse, file.name);
				} else if (srcUrl.startsWith("data:image/")) {
					const a = document.createElement("a");
					a.href = srcUrl;
					a.download = file.name;
					a.click();
				}
			};
		}
		if (window.lucide) window.lucide.createIcons();
	}

	// ============================================================
	// MODAL
	// ============================================================
	const modalOverlay = document.getElementById("modalOverlay");
	const modalTitle = document.getElementById("modalTitle");
	const modalInput = document.getElementById("modalInput");
	const modalMessage = document.getElementById("modalMessage");
	const modalInputHint = document.getElementById("modalInputHint");
	const modalConfirmBtns = document.getElementById("modalConfirmButtons");
	const modalConfirmBtn = document.getElementById("modalConfirmBtn");
	const modalCancelBtn = document.getElementById("modalCancelBtn");
	const modalChoiceBtns = document.getElementById("modalChoiceButtons");
	const modalAlertBtns = document.getElementById("modalAlertButtons");
	const modalAlertOkBtn = document.getElementById("modalAlertOkBtn");
	if (modalAlertOkBtn) {
		modalAlertOkBtn.onclick = () => hideModal();
	}
	let modalCb = null;

	function showInputModal(title, def, cb) {
		modalTitle.textContent = title;
		modalInput.value = def || "";
		modalInput.classList.remove("hidden");
		modalMessage.classList.add("hidden");
		modalInputHint.classList.remove("hidden");
		modalInputHint.innerHTML = "Press <b>Enter</b> to confirm, <b>Esc</b> to cancel";
		modalConfirmBtns.classList.add("hidden");
		if (modalAlertBtns) modalAlertBtns.classList.add("hidden");
		if (modalChoiceBtns) { modalChoiceBtns.innerHTML = ""; modalChoiceBtns.classList.add("hidden"); }
		modalOverlay.classList.add("active");
		setTimeout(() => { modalInput.focus(); modalInput.select(); }, 30);
		modalCb = cb;
	}
	function showConfirmModal(title, msg, cb, danger = false) {
		modalTitle.textContent = title;
		modalMessage.textContent = msg;
		modalInput.classList.add("hidden");
		modalMessage.classList.remove("hidden");
		modalInputHint.classList.add("hidden");
		modalConfirmBtns.classList.remove("hidden");
		if (modalAlertBtns) modalAlertBtns.classList.add("hidden");
		if (modalChoiceBtns) { modalChoiceBtns.innerHTML = ""; modalChoiceBtns.classList.add("hidden"); }
		modalConfirmBtn.textContent = danger ? "Delete" : "Confirm";
		modalConfirmBtn.className = danger ? "modal-btn danger" : "modal-btn primary";
		modalOverlay.classList.add("active");
		modalCb = cb;
		setTimeout(() => { if (modalConfirmBtn) modalConfirmBtn.focus(); }, 30);
	}
	function showAlertModal(title, msg) {
		modalTitle.textContent = title;
		modalMessage.textContent = msg;
		modalInput.classList.add("hidden");
		modalMessage.classList.remove("hidden");
		modalConfirmBtns.classList.add("hidden");
		if (modalAlertBtns) modalAlertBtns.classList.remove("hidden");
		modalInputHint.classList.remove("hidden");
		modalInputHint.innerHTML = "Press <b>Esc</b> or click OK to close";
		if (modalChoiceBtns) { modalChoiceBtns.innerHTML = ""; modalChoiceBtns.classList.add("hidden"); }
		modalOverlay.classList.add("active");
		modalCb = null;
		setTimeout(() => { if (modalAlertOkBtn) modalAlertOkBtn.focus(); }, 30);
	}
	function showChoiceModal({ title, message, choices, onSelect }) {
		modalTitle.textContent = title;
		modalMessage.textContent = message;
		modalInput.classList.add("hidden");
		modalMessage.classList.remove("hidden");
		modalConfirmBtns.classList.add("hidden");
		if (modalAlertBtns) modalAlertBtns.classList.add("hidden");
		modalInputHint.classList.remove("hidden");
		modalInputHint.innerHTML = "Press <b>Esc</b> to cancel";

		if (modalChoiceBtns) {
			modalChoiceBtns.innerHTML = "";
			modalChoiceBtns.classList.remove("hidden");

			choices.forEach(ch => {
				const btn = document.createElement("button");
				btn.className = `modal-choice-btn ${ch.primary ? "primary" : ch.danger ? "danger" : ""}`;
				btn.innerHTML = `
					<span class="modal-choice-btn-title">${escHtml(ch.label)}</span>
					${ch.description ? `<span class="modal-choice-btn-desc">${escHtml(ch.description)}</span>` : ""}
				`;
				btn.onclick = () => {
					hideModal();
					if (onSelect) onSelect(ch.action);
				};
				modalChoiceBtns.appendChild(btn);
			});
		}

		modalOverlay.classList.add("active");
		modalCb = (confirmed) => {
			if (!confirmed && onSelect) onSelect("cancel");
		};
		setTimeout(() => {
			const firstChoice = modalChoiceBtns?.querySelector("button");
			if (firstChoice) firstChoice.focus();
		}, 30);
	}
	function hideModal() {
		modalOverlay.classList.remove("active");
		if (modalConfirmBtns) modalConfirmBtns.classList.add("hidden");
		if (modalAlertBtns) modalAlertBtns.classList.add("hidden");
		if (modalChoiceBtns) {
			modalChoiceBtns.innerHTML = "";
			modalChoiceBtns.classList.add("hidden");
		}
		modalCb = null;
	}
	window.showInputModal = showInputModal;
	window.showConfirmModal = showConfirmModal;
	window.showAlertModal = showAlertModal;
	window.showChoiceModal = showChoiceModal;
	window.hideModal = hideModal;

	modalInput.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			const cb = modalCb;
			if (cb) cb(modalInput.value.trim());
			// If the callback opened a NEW modal (e.g. a duplicate-name alert),
			// modalCb will have changed — don't hide that new modal.
			if (modalCb === cb) hideModal();
		}
		if (e.key === "Escape") {
			if (modalCb) modalCb(false);
			hideModal();
		}
	});
	modalConfirmBtn.onclick = () => { if (modalCb) modalCb(true); hideModal(); };
	modalCancelBtn.onclick = () => { if (modalCb) modalCb(false); hideModal(); };
	modalOverlay.addEventListener("click", (e) => {
		if (e.target === modalOverlay) {
			if (modalCb) modalCb(false);
			hideModal();
		}
	});

	document.addEventListener("keydown", (e) => {
		if (!modalOverlay.classList.contains("active")) return;
		if (e.key === "Escape") {
			e.preventDefault();
			if (modalCb) modalCb(false);
			hideModal();
			return;
		}
		if (e.key === "Tab") {
			const container = document.querySelector(".modal-container");
			if (!container) return;
			const focusable = Array.from(
				container.querySelectorAll(
					'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
				)
			).filter(el => el.offsetParent !== null && !el.closest(".hidden"));

			if (focusable.length === 0) return;
			const first = focusable[0];
			const last = focusable[focusable.length - 1];

			if (e.shiftKey) {
				if (document.activeElement === first || !container.contains(document.activeElement)) {
					e.preventDefault();
					last.focus();
				}
			} else {
				if (document.activeElement === last || !container.contains(document.activeElement)) {
					e.preventDefault();
					first.focus();
				}
			}
		}
	});

	// ============================================================
	// HELP / ONBOARDING MODAL
	// ============================================================
	const helpModalOverlay = document.getElementById("helpModalOverlay");

	function openHelpModal() {
		if (!helpModalOverlay) return;
		helpModalOverlay.classList.add("active");
		if (window.lucide) window.lucide.createIcons();
		const focusBtn = helpModalOverlay.querySelector(".help-got-it-btn") || helpModalOverlay.querySelector(".help-close-btn");
		setTimeout(() => { if (focusBtn) focusBtn.focus(); }, 30);
	}

	function hideHelpModal() {
		if (!helpModalOverlay) return;
		helpModalOverlay.classList.remove("active");
	}

	function toggleHelpModal() {
		if (helpModalOverlay?.classList.contains("active")) {
			hideHelpModal();
		} else {
			openHelpModal();
		}
	}

	window.openHelpModal = openHelpModal;
	window.hideHelpModal = hideHelpModal;
	window.toggleHelpModal = toggleHelpModal;

	helpModalOverlay?.addEventListener("click", (e) => {
		if (e.target === helpModalOverlay) hideHelpModal();
	});

	document.addEventListener("keydown", (e) => {
		if (!helpModalOverlay || !helpModalOverlay.classList.contains("active")) return;
		if (e.key === "Escape" || e.key === "?" || e.key === "F1" || (e.altKey && (e.key.toLowerCase() === "h" || e.code === "KeyH"))) {
			e.preventDefault();
			e.stopImmediatePropagation();
			hideHelpModal();
			return;
		}
		if (e.key === "Tab") {
			const container = helpModalOverlay.querySelector(".help-modal-container");
			if (!container) return;
			const focusable = Array.from(
				container.querySelectorAll(
					'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
				)
			).filter(el => el.offsetParent !== null && !el.closest(".hidden"));

			if (focusable.length === 0) return;
			const first = focusable[0];
			const last = focusable[focusable.length - 1];

			if (e.shiftKey) {
				if (document.activeElement === first || !container.contains(document.activeElement)) {
					e.preventDefault();
					last.focus();
				}
			} else {
				if (document.activeElement === last || !container.contains(document.activeElement)) {
					e.preventDefault();
					first.focus();
				}
			}
		}
	});

	// ============================================================
	// FILESYSTEM SYNC
	// ============================================================
	function cloneFileNode(node) {
		return KeepLocalMarkdown && typeof KeepLocalMarkdown.cloneFileNode === "function"
			? KeepLocalMarkdown.cloneFileNode(node)
			: (node ? { ...node, children: Array.isArray(node.children) ? node.children.map(cloneFileNode) : undefined } : null);
	}

	function mergeFileTrees(baseFolderFiles, localFiles) {
		if (KeepLocalMarkdown && typeof KeepLocalMarkdown.mergeFileTrees === "function") {
			return KeepLocalMarkdown.mergeFileTrees(baseFolderFiles, localFiles, {
				idGenerator: () => uid("file"),
				nameExists: nameExistsInArray,
				isImage: isImageFile
			});
		}

		const merged = (baseFolderFiles || []).map(cloneFileNode);

		function mergeNodes(targetArr, sourceNodes) {
			for (const src of (sourceNodes || [])) {
				if (!src) continue;
				if (src.type === "file") {
					const existing = targetArr.find(x => x.type === "file" && x.name?.toLowerCase() === src.name?.toLowerCase());
					if (!existing) {
						targetArr.push(cloneFileNode(src));
					} else {
						const isSrcImg = !!(src.isBinary || isImageFile(src.name) || isBinaryDocumentFile(src.name));
						const isExistingImg = !!(existing.isBinary || isImageFile(existing.name) || isBinaryDocumentFile(existing.name));

						if (isSrcImg || isExistingImg) {
							// Preserve valid binary attachment data; do not duplicate images into (local) copies
							const hasExistingContent = existing.content && (typeof existing.content !== "object" || (typeof Blob !== "undefined" && existing.content instanceof Blob) || (typeof ArrayBuffer !== "undefined" && (existing.content instanceof ArrayBuffer || ArrayBuffer.isView(existing.content))));
							const hasSrcContent = src.content && (typeof src.content !== "object" || (typeof Blob !== "undefined" && src.content instanceof Blob) || (typeof ArrayBuffer !== "undefined" && (src.content instanceof ArrayBuffer || ArrayBuffer.isView(src.content))));

							if (!hasExistingContent && hasSrcContent) {
								existing.content = src.content;
								existing.isBinary = true;
								if (src.mimeType) existing.mimeType = src.mimeType;
								if (src.size) existing.size = src.size;
							}
						} else {
							const existingContent = typeof existing.content === "string" ? existing.content : "";
							const srcContent = typeof src.content === "string" ? src.content : "";
							if (existingContent !== srcContent) {
								const dot = src.name.lastIndexOf(".");
								const baseName = dot > 0 ? src.name.slice(0, dot) : src.name;
								const ext = dot > 0 ? src.name.slice(dot) : "";
								let counter = 1;
								let uniqueName = `${baseName} (local)${ext}`;
								while (nameExistsInArray(targetArr, uniqueName)) {
									counter++;
									uniqueName = `${baseName} (local ${counter})${ext}`;
								}
								const copy = cloneFileNode(src);
								copy.id = uid("file");
								copy.name = uniqueName;
								targetArr.push(copy);
							}
						}
					}
				} else if (src.type === "folder") {
					const existingFolder = targetArr.find(x => x.type === "folder" && x.name?.toLowerCase() === src.name?.toLowerCase());
					if (!existingFolder) {
						targetArr.push(cloneFileNode(src));
					} else {
						existingFolder.children = existingFolder.children || [];
						mergeNodes(existingFolder.children, src.children || []);
					}
				}
			}
		}

		mergeNodes(merged, localFiles || []);
		return merged;
	}

	window.saveWorkspace = async function () {
		if (!supportsFS) {
			if (!isSecure) {
				showAlertModal("Insecure Context", `Folder sync requires a Secure Context (HTTPS or localhost). Please access via http://localhost:${window.location.port || 8000}.`);
			} else {
				showAlertModal("Not supported", "Requires Chrome, Edge, or Brave.");
			}
			return;
		}
		await autoSaveCurrentFile();
		try {
			const handle = await window.showDirectoryPicker({ mode: "readwrite" });

			// Check if current workspace was already linked to this handle or matches stored IDB handle
			let isSameAsCurrentWs = false;
			if (workspaceHandle && typeof handle.isSameEntry === "function") {
				try {
					isSameAsCurrentWs = await handle.isSameEntry(workspaceHandle);
				} catch (_) { }
			}
			if (!isSameAsCurrentWs && activeWsId) {
				try {
					const storedActiveHandle = await idbGet(`handle_${activeWsId}`);
					if (storedActiveHandle && typeof handle.isSameEntry === "function") {
						isSameAsCurrentWs = await handle.isSameEntry(storedActiveHandle);
					}
				} catch (_) { }
			}

			if (isSameAsCurrentWs) {
				workspaceHandle = handle;
				fsPermissionGranted = true;
				await idbSet(`handle_${activeWsId}`, handle);
				updateFolderUI();
				await flushDiskSync();
				await resyncFromDisk();
				return;
			}

			// Check if another workspace is already linked to this exact folder handle
			const otherWs = await findWorkspaceByHandle(handle);
			if (otherWs && otherWs.id !== activeWsId) {
				const activeWsObj = workspaces.find(w => w.id === activeWsId);
				const currentWsName = activeWsObj?.name || "Current Workspace";
				const userChoice = await new Promise(res => {
					showChoiceModal({
						title: "Folder Already Linked to Another Workspace",
						message: `The folder "${handle.name}" is already linked to "${otherWs.name}". A folder should belong to only one workspace to avoid sync collisions and out-of-date caches. What would you like to do?`,
						choices: [
							{
								label: `Switch to "${otherWs.name}"`,
								description: `Open the workspace that already owns this folder.`,
								action: "switch",
								primary: true
							},
							{
								label: `Transfer Folder to "${currentWsName}"`,
								description: `Unlink "${otherWs.name}" and make "${currentWsName}" the sole workspace for this folder.`,
								action: "transfer"
							},
							{
								label: "Cancel",
								description: "Keep current workspace settings without changing folder.",
								action: "cancel"
							}
						],
						onSelect: action => res(action)
					});
				});

				if (userChoice === "switch") {
					await openWorkspace(otherWs.id);
					return;
				}
				if (userChoice === "transfer") {
					// Unlink from otherWs so only activeWsId owns this folder
					otherWs.folderName = null;
					await idbDel(`handle_${otherWs.id}`);
					saveWorkspaceMeta();
				} else {
					return;
				}
			}

			const readFiles = await readDirectoryHandle(handle);

			const finalizeConnection = async (chosenFiles, pushToDisk = false) => {
				workspaceHandle = handle;
				fsPermissionGranted = true;
				await idbSet(`handle_${activeWsId}`, handle);
				updateWsMeta(activeWsId, { folderName: handle.name, fileCount: countAllFiles(chosenFiles) });
				files = chosenFiles;
				saveWsFiles(activeWsId);
				if (pushToDisk) {
					await saveNodes(handle, files);
				}
				updateFolderUI();
				render();
				if (!selectedId || !findNode(files, selectedId)) {
					selectedId = findFirstFile(files)?.id || null;
				}
				await loadFile();
			};

			const localFileCount = countAllFiles(files);
			const folderFileCount = countAllFiles(readFiles);

			// Case 1: Folder has files AND local workspace has existing notes -> Smart Prompt
			if (localFileCount > 0 && folderFileCount > 0) {
				showChoiceModal({
					title: "Connect Folder: Existing Files Detected",
					message: `The folder "${handle.name}" contains ${folderFileCount} note${folderFileCount === 1 ? "" : "s"}, but your workspace already has ${localFileCount} local note${localFileCount === 1 ? "" : "s"}. What would you like to do?`,
					choices: [
						{
							label: "Merge Notes (Recommended)",
							description: "Keep both: copy local notes into the folder and import folder notes.",
							action: "merge",
							primary: true
						},
						{
							label: "Use Folder Notes Only",
							description: "Replace current local notes with the files from the chosen folder.",
							action: "replace",
							danger: true
						},
						{
							label: "Cancel",
							description: "Do not connect this folder. Pick an empty folder if you want a clean sync.",
							action: "cancel"
						}
					],
					onSelect: async (action) => {
						if (action === "merge") {
							const merged = mergeFileTrees(readFiles, files);
							await finalizeConnection(merged, true /* push local notes to folder */);
						} else if (action === "replace") {
							await finalizeConnection(readFiles, false);
						}
					}
				});
				return;
			}

			// Case 2: Folder is empty -> push local files to it
			if (folderFileCount === 0) {
				await finalizeConnection(files, true);
				return;
			}

			// Case 3: Local workspace is empty -> load folder's files
			await finalizeConnection(readFiles, false);

		} catch (err) {
			if (err.name !== "AbortError") showAlertModal("Error", err.message);
		}
	};

	window.resyncFromDisk = async function () {
		if (!workspaceHandle) {
			showAlertModal("No Folder Connected", "Connect a system folder to enable folder re-syncing.");
			return;
		}
		await autoSaveCurrentFile();
		try {
			const perm = await workspaceHandle.requestPermission({ mode: "readwrite" });
			if (perm !== "granted") {
				fsPermissionGranted = false;
				updateFolderUI();
				showAlertModal("Permission denied", "Could not access the folder.");
				return;
			}
			fsPermissionGranted = true;
			updateFolderUI();

			// Cancel pending debounced disk sync so stale memory isn't written back to disk
			if (diskSyncTimer) {
				clearTimeout(diskSyncTimer);
				diskSyncTimer = null;
			}
			if (isSyncing) {
				await new Promise(r => syncWaiters.push(r));
			}

			const prevSelectedId = selectedId;
			const prevSelectedPath = selectedId ? getPath(selectedId).map(n => n.name).join("/") : null;

			files = await readDirectoryHandle(workspaceHandle, files);
			if (activeWsId) {
				saveWsFiles(activeWsId);
				updateWsMeta(activeWsId, { fileCount: countAllFiles(files) });
			}

			// Preserve selectedId if file still exists on disk
			if (prevSelectedId && findNode(files, prevSelectedId)) {
				selectedId = prevSelectedId;
			} else if (prevSelectedPath) {
				const found = findNodeByPath(files, prevSelectedPath);
				selectedId = found ? found.id : null;
			} else {
				selectedId = null;
			}

			render();
			await loadFile();
			wsStatusBadge.textContent = "Synced ✓";
			setTimeout(() => {
				if (workspaceHandle && fsPermissionGranted) wsStatusBadge.textContent = workspaceHandle.name;
			}, 1500);
		} catch (e) { showAlertModal("Sync error", e.message); }
	};

	async function readDirectoryHandle(dirHandle, existingNodes = null) {
		const SKIP = new Set(["node_modules", ".git", ".svn", "dist", "build", "__pycache__", ".next", ".cache"]);
		const TEXT_EXTS = new Set(["txt", "md", "js", "ts", "jsx", "tsx", "html", "css", "json", "yaml", "yml",
			"toml", "xml", "csv", "sh", "bash", "py", "rb", "go", "rs", "java", "c", "cpp", "h", "php",
			"vue", "svelte", "env", "gitignore", "dockerfile", "sql", "graphql", "mdx", "ini", "cfg", "conf", "log"]);
		const result = [];

		async function readDir(handle, arr, existingArr = null) {
			const entries = [];
			for await (const [name, entry] of handle.entries()) entries.push([name, entry]);
			entries.sort((a, b) => {
				if (a[1].kind !== b[1].kind) return a[1].kind === "directory" ? -1 : 1;
				return a[0].localeCompare(b[0]);
			});
			for (const [name, entry] of entries) {
				if (name.startsWith(".")) continue;
				const matchedExisting = Array.isArray(existingArr)
					? existingArr.find(n => n.name === name && (n.type === (entry.kind === "directory" ? "folder" : "file")))
					: null;

				if (entry.kind === "directory") {
					if (SKIP.has(name)) continue;
					const children = [];
					await readDir(entry, children, matchedExisting?.children);
					arr.push({
						id: matchedExisting?.id || uid("folder"),
						name,
						type: "folder",
						isOpen: matchedExisting ? !!matchedExisting.isOpen : false,
						children
					});
				} else {
					const ext = name.split(".").pop()?.toLowerCase();
					const isText = TEXT_EXTS.has(ext) || ext === "csv" || ext === "tsv";
					const isImg = isImageFile(name);
					const isDocBin = !isImg && isBinaryDocumentFile(name);
					const isBin = isImg || isDocBin;
					if (!isText && !isBin) continue;
					try {
						const f = await entry.getFile();
						const mimeType = f.type || (isImg ? getImageMimeType(name) : (isDocBin ? getDocumentMimeType(name) : "text/plain"));
						let content;
						if (isBin) {
							const buf = await f.arrayBuffer();
							content = new Blob([buf], { type: mimeType });
						} else {
							content = await f.text();
						}
						arr.push({
							id: matchedExisting?.id || uid("file"),
							name,
							type: "file",
							isBinary: isBin,
							mimeType,
							content,
							_diskContent: content
						});
					} catch (e) { console.warn("Skip:", name, e); }
				}
			}
		}
		await readDir(dirHandle, result, existingNodes);
		return result;
	}

	async function writeFile(dirHandle, name, content) {
		const fh = await dirHandle.getFileHandle(name, { create: true });
		const w = await fh.createWritable();
		if (content && typeof content === "object" && !(content instanceof Blob) && !(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
			console.warn("[KeepLocal] Refusing to write invalid plain object to file:", name);
			await w.close();
			return;
		}
		await w.write(content ?? "");
		await w.close();
	}

	async function saveNodes(dirHandle, nodes) {
		for (const n of nodes) {
			if (n.type === "file") {
				if (n._diskContent !== n.content) {
					try {
						let contentToWrite = n.content;
						if (contentToWrite && typeof contentToWrite === "object" && !(contentToWrite instanceof Blob) && !(contentToWrite instanceof ArrayBuffer) && !ArrayBuffer.isView(contentToWrite)) {
							console.warn("[KeepLocal] Skipping write of invalid object content for:", n.name);
							continue;
						}
						await writeFile(dirHandle, n.name, contentToWrite ?? "");
						n._diskContent = n.content;
					} catch (writeErr) {
						if (writeErr.name === "NotAllowedError") throw writeErr;
						console.warn("[KeepLocal] Error writing file to disk:", n.name, writeErr);
					}
				}
			} else {
				try {
					const sub = await dirHandle.getDirectoryHandle(n.name, { create: true });
					await saveNodes(sub, n.children || []);
				} catch (dirErr) {
					if (dirErr.name === "NotAllowedError") throw dirErr;
					console.warn("[KeepLocal] Error writing directory to disk:", n.name, dirErr);
				}
			}
		}
	}

	let diskSyncTimer = null;
	let isSyncing = false;
	let syncPending = false;
	let syncWaiters = [];

	function requestDiskSync(delay = 1000) {
		if (!workspaceHandle) return;
		clearTimeout(diskSyncTimer);
		diskSyncTimer = setTimeout(() => {
			diskSyncTimer = null;
			performDiskSync();
		}, delay);
	}

	async function flushDiskSync() {
		if (diskSyncTimer) {
			clearTimeout(diskSyncTimer);
			diskSyncTimer = null;
		}
		if (!workspaceHandle) return;
		if (isSyncing) {
			syncPending = true;
			return new Promise((resolve) => {
				syncWaiters.push(resolve);
			});
		}
		return performDiskSync();
	}

	async function performDiskSync() {
		if (!workspaceHandle) return;
		if (!fsPermissionGranted) {
			updateFolderUI();
			return;
		}
		if (isSyncing) {
			syncPending = true;
			return new Promise((resolve) => {
				syncWaiters.push(resolve);
			});
		}

		isSyncing = true;
		if (wsStatusBadge && workspaceHandle) {
			wsStatusBadge.textContent = "Saving…";
		}

		try {
			// Process only explicitly tracked deletions (never purge unmanaged disk entries)
			if (pendingDeletions.length > 0) {
				const remaining = [];
				for (const item of pendingDeletions) {
					try {
						let dir = workspaceHandle;
						for (const part of item.pathParts) {
							dir = await dir.getDirectoryHandle(part, { create: false });
						}
						await dir.removeEntry(item.name, { recursive: true });
					} catch (err) {
						if (err.name === "NotAllowedError") {
							fsPermissionGranted = false;
							updateFolderUI();
							remaining.push(item);
						} else if (err.name !== "NotFoundError") {
							console.warn("Could not remove entry from disk:", item, err);
						}
					}
				}
				pendingDeletions = remaining;
				if (activeWsId) saveWsDeletions(activeWsId);
			}

			// Write managed files to disk (with dirty checking)
			await saveNodes(workspaceHandle, files);

			if (wsStatusBadge && workspaceHandle && fsPermissionGranted) {
				wsStatusBadge.textContent = "Saved ✓";
				setTimeout(() => {
					if (workspaceHandle && fsPermissionGranted && !isSyncing && !syncPending) {
						wsStatusBadge.textContent = workspaceHandle.name;
					}
				}, 1500);
			}
		} catch (e) {
			if (e.name === "NotAllowedError") {
				fsPermissionGranted = false;
				updateFolderUI();
			} else {
				console.warn("Sync error:", e);
				if (wsStatusBadge && workspaceHandle) {
					wsStatusBadge.textContent = workspaceHandle.name;
				}
			}
		} finally {
			isSyncing = false;
			const waiters = [...syncWaiters];
			syncWaiters = [];

			if (syncPending) {
				syncPending = false;
				performDiskSync()
					.catch(err => {
						console.warn("Subsequent sync error:", err);
					})
					.finally(() => {
						waiters.forEach(res => res());
					});
			} else {
				waiters.forEach(res => res());
			}
		}
	}

	async function syncWorkspace(immediate = true) {
		if (immediate) {
			return flushDiskSync();
		} else {
			requestDiskSync(1000);
		}
	}

	// ============================================================
	// FILE OPERATIONS
	// ============================================================
	function getTarget(explicitTargetId = null) {
		const targetId = (typeof explicitTargetId === "string" && explicitTargetId)
			? explicitTargetId
			: (explorerRootSelected ? null : (selectedTreeId || selectedId));
		if (!targetId) return { array: files, node: null };
		const n = findNode(files, targetId);
		if (!n) return { array: files, node: null };
		if (n.type === "folder") {
			if (!Array.isArray(n.children)) n.children = [];
			return { array: n.children, node: n };
		}
		const p = findParent(files, targetId);
		return { array: p ? p.children : files, node: p };
	}

	function expandAncestors(nodeId) {
		const pathNodes = getPath(nodeId) || [];
		for (let i = 0; i < pathNodes.length - 1; i++) {
			if (pathNodes[i]?.type === "folder") {
				pathNodes[i].isOpen = true;
			}
		}
	}

	window.addFile = async function (explicitTargetId = null) {
		if (isAddingFile) return;
		isAddingFile = true;
		let nf = null;
		try {
			await autoSaveCurrentFile();
			const t = getTarget(explicitTargetId);
			let name = "untitled.md", c = 1;
			while (nameExistsInArray(t.array, name)) name = `untitled-${c++}.md`;
			nf = { id: uid("file"), name, type: "file", content: "" };
			t.array.push(nf);
			if (t.node) t.node.isOpen = true;
			if (!openTabs.includes(nf.id)) {
				openTabs.push(nf.id);
			}
			selectedId = nf.id;
			selectedTreeId = nf.id;
			explorerRootSelected = false;
			expandAncestors(nf.id);
			persistCurrent();
			render();
		} finally {
			isAddingFile = false;
		}
		if (nf) {
			await loadFile();
			syncWorkspace();
			notifyCollabTreeChanged();
			clearTimeout(inlineRenameTimer);
			const createdId = nf.id;
			inlineRenameTimer = setTimeout(() => {
				if (selectedId === createdId) beginInlineRename(createdId);
			}, 60);
		}
	};

	window.addFolder = async function (explicitTargetId = null) {
		if (selectedId && findNode(files, selectedId)?.type === "file") {
			await autoSaveCurrentFile();
		}
		const t = getTarget(explicitTargetId);
		let name = "New Folder", c = 1;
		while (nameExistsInArray(t.array, name)) name = `New Folder ${c++}`;
		const nf = { id: uid("folder"), name, type: "folder", isOpen: true, children: [] };
		t.array.push(nf);
		if (t.node) t.node.isOpen = true;
		// Track selected folder in Explorer while keeping selectedId on active editor file
		selectedTreeId = nf.id;
		explorerRootSelected = false;
		expandAncestors(nf.id);
		persistCurrent();
		render();
		notifyCollabTreeChanged();
		clearTimeout(inlineRenameTimer);
		inlineRenameTimer = setTimeout(() => beginInlineRename(nf.id), 40);
		syncWorkspace();
	};

	function hasOpenFolder(nodes) {
		if (!Array.isArray(nodes)) return false;
		for (const n of nodes) {
			if (n && n.type === "folder") {
				if (n.isOpen) return true;
				if (hasOpenFolder(n.children)) return true;
			}
		}
		return false;
	}

	function collapseFoldersRecursive(nodes) {
		if (!Array.isArray(nodes)) return false;
		let changed = false;
		for (const n of nodes) {
			if (!n || n.type !== "folder") continue;
			if (n.isOpen) {
				n.isOpen = false;
				changed = true;
			}
			if (collapseFoldersRecursive(n.children)) changed = true;
		}
		return changed;
	}

	function updateCollapseFoldersBtnState() {
		const btn = document.getElementById("collapseFoldersBtn");
		if (!btn) return;
		btn.classList.toggle("is-dimmed", !hasOpenFolder(files));
	}

	window.collapseAllFolders = function () {
		const changed = collapseFoldersRecursive(files);
		if (selectedTreeId && findNode(files, selectedTreeId)?.type === "folder") {
			selectedTreeId = null;
			document.querySelectorAll(".file-item.folder-selected").forEach(x => x.classList.remove("folder-selected"));
		}
		if (changed) {
			persistCurrent();
			render();
		} else {
			updateCollapseFoldersBtnState();
		}
	};

	window.renameNode = function (id) {
		render();
		setTimeout(() => beginInlineRename(id), 30);
	};

	function collectDescendantIds(node, set = new Set()) {
		set.add(node.id);
		if (node.children) {
			for (const child of node.children) collectDescendantIds(child, set);
		}
		return set;
	}

	window.deleteNode = function (id) {
		const n = findNode(files, id);
		if (!n) return;
		showConfirmModal("Delete", `Delete "${n.name}"?`, async (ok) => {
			if (!ok) return;
			const fullPath = getPath(id);
			const pathParts = fullPath.slice(0, -1).map(x => x.name);
			queueDiskDeletion(pathParts, n.name);

			const deletedIds = collectDescendantIds(n);
			if (deletedIds.has(selectedId)) {
				clearTimeout(editorSaveTimer);
				editorSaveTimer = null;
			}
			const p = findParent(files, id);
			if (p) p.children = p.children.filter(c => c.id !== id);
			else files = files.filter(c => c.id !== id);

			openTabs = openTabs.filter(tid => !deletedIds.has(tid));
			if (typeof attachmentBlobUrlMap !== "undefined") {
				deletedIds.forEach(did => {
					const u = attachmentBlobUrlMap.get(did);
					if (u) {
						URL.revokeObjectURL(u);
						attachmentBlobUrlMap.delete(did);
					}
				});
			}
			if (deletedIds.has(selectedId)) {
				selectedId = openTabs.length > 0 ? openTabs[openTabs.length - 1] : null;
				await loadFile();
			}
			if (deletedIds.has(selectedTreeId)) {
				selectedTreeId = selectedId;
			}
			persistCurrent(); render(); syncWorkspace(); notifyCollabTreeChanged();
		}, true);
	};

	window.moveNode = function (srcId, tgtId) {
		if (srcId === tgtId) return;
		const src = findNode(files, srcId);
		if (!src) return;
		if (src.type === "folder") {
			const hasD = (ns, id) => ns.some(n => n.id === id || (n.children && hasD(n.children, id)));
			if (hasD(src.children, tgtId)) return;
		}

		const oldName = src.name;
		const oldFullPath = getPath(srcId);
		const oldPathParts = oldFullPath.slice(0, -1).map(x => x.name);

		const op = findParent(files, srcId);
		if (op) op.children = op.children.filter(n => n.id !== srcId);
		else files = files.filter(n => n.id !== srcId);

		let arr = files;
		let tp = null;
		if (tgtId) {
			const tgt = findNode(files, tgtId);
			if (tgt) {
				arr = tgt.type === "folder" ? tgt.children : (findParent(files, tgtId)?.children || files);
				tp = tgt.type === "folder" ? tgt : findParent(files, tgtId);
			}
		}

		if (nameExistsInArray(arr, src.name, src.id)) {
			src.name = uniqueNodeName(arr, src.name, src.id);
		}

		arr.push(src);
		if (tp) tp.isOpen = true;

		const newFullPath = getPath(srcId);
		const newPathParts = newFullPath.slice(0, -1).map(x => x.name);
		if (oldPathParts.join("/") !== newPathParts.join("/") || oldName !== src.name) {
			queueDiskDeletion(oldPathParts, oldName);
			const clearDiskContent = (node) => {
				delete node._diskContent;
				if (node.children) node.children.forEach(clearDiskContent);
			};
			clearDiskContent(src);
		}

		persistCurrent(); render(); syncWorkspace(); notifyCollabTreeChanged();
	};

	function persistCurrent() {
		if (!activeWsId) return;
		updateWsMeta(activeWsId, { fileCount: countAllFiles(files) });
		saveWsFiles(activeWsId);
		saveWsConfig(activeWsId);
	}

	function notifyCollabTreeChanged() {
		if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive() && window.KeepLocalCollabManager.getScope() === "workspace") {
			if (typeof window.KeepLocalCollabManager.syncFileTree === "function") {
				window.KeepLocalCollabManager.syncFileTree(files);
			}
		}
	}

	// ============================================================
	// INLINE RENAME
	// ============================================================
	function beginInlineRename(id) {
		inlineRenameId = id;
		const el = fileTreeEl.querySelector(`[data-id="${id}"]`);
		const span = el?.querySelector(".item-name");
		if (!el || !span) return;
		const n = findNode(files, id);
		if (!n) return;

		const input = document.createElement("input");
		input.type = "text";
		input.value = n.name;
		input.className = "inline-rename-input";
		input.id = `inlineRename_${id}`;
		input.name = `inlineRename_${id}`;
		input.autocomplete = "off";
		span.replaceWith(input);
		input.focus();
		const dot = n.name.lastIndexOf(".");
		input.setSelectionRange(0, dot > 0 ? dot : n.name.length);

		let isCancelled = false;
		const commit = () => {
			if (isCancelled) return;
			inlineRenameId = null;
			const newName = input.value.trim();
			if (!newName || newName === n.name) { render(); return; }
			if (newName === "." || newName === ".." || /[\\/:*?"<>|]/.test(newName)) {
				showAlertModal("Invalid name", "Names cannot be '.' or '..' and cannot contain any of the following characters: \\ / : * ? \" < > |");
				render();
				return;
			}
			const p = findParent(files, id);
			const arr = p ? p.children : files;
			if (nameExistsInArray(arr, newName, id)) {
				showAlertModal("Duplicate name", `"${newName}" already exists here.`);
				render(); return;
			}
			const fullPath = getPath(id);
			const pathParts = fullPath.slice(0, -1).map(x => x.name);
			queueDiskDeletion(pathParts, n.name);
			n.name = newName;
			const clearDiskContent = (node) => {
				delete node._diskContent;
				if (node.children) node.children.forEach(clearDiskContent);
			};
			clearDiskContent(n);
			persistCurrent(); syncWorkspace(); render(); notifyCollabTreeChanged();
			if (selectedId === id && n.type === "file") {
				loadFile();
			}
		};

		input.addEventListener("blur", commit);
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") { e.preventDefault(); input.blur(); }
			if (e.key === "Escape") { isCancelled = true; inlineRenameId = null; render(); }
		});
	}

	// ============================================================
	// EXPORT / IMPORT
	// ============================================================
	window.exportAll = async function () {
		await autoSaveCurrentFile();
		const zip = new JSZip();
		addToZip(zip, files);
		const blob = await zip.generateAsync({ type: "blob" });
		const exportName = (sidebarWsName?.textContent || "export").replace(/[/\\:*?"<>|]/g, "_").trim() || "export";
		downloadBlob(blob, `${exportName}.zip`);
	};
	window.exportFolder = async function (id) {
		await autoSaveCurrentFile();
		const n = findNode(files, id);
		if (!n || n.type !== "folder") return;
		const zip = new JSZip();
		addToZip(zip.folder(n.name), n.children);
		const blob = await zip.generateAsync({ type: "blob" });
		const folderName = (n.name || "folder").replace(/[/\\:*?"<>|]/g, "_").trim() || "folder";
		downloadBlob(blob, `${folderName}.zip`);
	};
	function addToZip(zipObj, nodes) {
		for (const n of nodes) {
			if (n.type === "file") {
				if (isImageFile(n.name) || n.isBinary) {
					zipObj.file(n.name, n.content, { binary: true });
				} else {
					zipObj.file(n.name, n.content || "");
				}
			} else {
				addToZip(zipObj.folder(n.name), n.children || []);
			}
		}
	}
	function downloadBlob(blob, name) {
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = name;
		a.style.display = "none";
		document.body.appendChild(a);
		a.click();
		setTimeout(() => {
			if (a.parentNode) a.parentNode.removeChild(a);
			URL.revokeObjectURL(url);
		}, 1000);
	}

	window.handleImport = async function (event) {
		const file = event.target.files[0];
		if (!file) return;

		try {
			const buffer = await file.arrayBuffer();
			const zip = await JSZip.loadAsync(buffer);
			const folders = { "": files };

			const fileEntries = [];
			zip.forEach((rel, entry) => {
				if (entry.dir) return;
				const normalized = rel.replace(/\\/g, "/");
				fileEntries.push({ path: normalized, entry });
			});

			// Synchronously build folder hierarchy to prevent race conditions (ZIP-01, ZIP-02, AUDIT-12)
			for (const { path } of fileEntries) {
				const parts = resolveSafeZipPath(path);
				const fname = parts.pop();
				if (!fname) continue;
				let arr = files, curPath = "";
				for (const dir of parts) {
					const fp = curPath ? `${curPath}/${dir}` : dir;
					if (!folders[fp]) {
						let existingFolder = arr.find(n => n.type === "folder" && n.name.toLowerCase() === dir.toLowerCase());
						if (!existingFolder) {
							existingFolder = { id: uid("folder"), name: dir, type: "folder", isOpen: true, children: [] };
							arr.push(existingFolder);
						}
						folders[fp] = existingFolder.children;
					}
					arr = folders[fp];
					curPath = fp;
				}
			}

			// Asynchronously read all file contents
			await Promise.all(fileEntries.map(async ({ path, entry }) => {
				const parts = resolveSafeZipPath(path);
				const fname = parts.pop();
				if (!fname) return;
				const isImg = isImageFile(fname);
				const isDocBin = !isImg && isBinaryDocumentFile(fname);
				const isBin = isImg || isDocBin;
				const mimeType = isImg ? getImageMimeType(fname) : (isDocBin ? getDocumentMimeType(fname) : "text/plain");
				let content;
				if (isBin) {
					const rawBlob = await entry.async("blob");
					content = new Blob([rawBlob], { type: mimeType });
				} else {
					content = await entry.async("string");
				}
				const dirPath = parts.join("/");
				const arr = folders[dirPath] || files;
				const safeName = uniqueNodeName(arr, fname);
				arr.push({
					id: uid("file"),
					name: safeName,
					type: "file",
					content,
					isBinary: isBin,
					mimeType
				});
			}));

			persistCurrent();
			render();
			syncWorkspace();
			notifyCollabTreeChanged();
			showAlertModal("Import complete", "Imported successfully.");
		} catch (err) {
			console.error("Failed to import ZIP:", err);
			showAlertModal("Import Failed", "The selected file is not a valid ZIP archive: " + (err.message || err));
		} finally {
			event.target.value = "";
		}
	};

	async function importUploadedFiles(fileList, targetFolderId = null) {
		const rawFiles = Array.from(fileList || []);
		if (!rawFiles.length) return;
		await autoSaveCurrentFile();
		let targetArr = files;
		if (targetFolderId) {
			const folderNode = findNode(files, targetFolderId);
			if (folderNode && folderNode.type === "folder") {
				folderNode.isOpen = true;
				folderNode.children = folderNode.children || [];
				targetArr = folderNode.children;
			}
		} else if (!explorerRootSelected && (selectedTreeId || selectedId)) {
			const selNode = findNode(files, selectedTreeId || selectedId);
			if (selNode && selNode.type === "folder") {
				selNode.isOpen = true;
				selNode.children = selNode.children || [];
				targetArr = selNode.children;
			}
		}
		let lastOpenedId = null;
		const importedBinaryNodes = [];
		for (const f of rawFiles) {
			const fname = (f.name || "").trim();
			if (!fname) continue;
			const isImg = isImageFile(fname);
			const isDocBin = !isImg && isBinaryDocumentFile(fname);
			const isBin = isImg || isDocBin;
			const mimeType = f.type || (isImg ? getImageMimeType(fname) : (isDocBin ? getDocumentMimeType(fname) : "text/plain"));
			let content;
			if (isBin) {
				const buf = await f.arrayBuffer();
				content = new Blob([buf], { type: mimeType });
			} else {
				content = await f.text();
			}
			const safeName = uniqueNodeName(targetArr, fname);
			const newNode = {
				id: uid("file"),
				name: safeName,
				type: "file",
				content,
				isBinary: isBin,
				mimeType
			};
			targetArr.push(newNode);
			if (isBin) importedBinaryNodes.push(newNode);
			if (!openTabs.includes(newNode.id)) openTabs.push(newNode.id);
			lastOpenedId = newNode.id;
		}
		if (lastOpenedId) {
			selectedId = lastOpenedId;
			selectedTreeId = lastOpenedId;
			explorerRootSelected = false;
			const ws = workspaces.find(w => w.id === activeWsId);
			if (ws) {
				ws.fileCount = countAllFiles(files);
				saveWorkspaceMeta();
			}
			persistCurrent();
			render();
			await loadFile();
			syncWorkspace();
			notifyCollabTreeChanged();
			if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive() && window.KeepLocalCollabManager.getScope() === "workspace") {
				for (const bn of importedBinaryNodes) {
					const pathParts = getPath(bn.id).map(x => x.name);
					window.KeepLocalCollabManager.shareAttachment(bn, pathParts.join("/") || bn.name);
				}
			}
		}
	}

	window.handleImportFiles = async function (event) {
		try {
			await importUploadedFiles(event?.target?.files);
		} catch (err) {
			console.error("Failed to import files:", err);
			showAlertModal("Import Failed", err?.message || "Could not import selected files.");
		} finally {
			if (event?.target) event.target.value = "";
		}
	};

	// ============================================================
	// CONTEXT MENU
	// ============================================================
	const contextMenu = document.getElementById("contextMenu");
	const ctxNewFile = document.getElementById("ctxNewFile");
	const ctxNewFolder = document.getElementById("ctxNewFolder");
	const ctxRename = document.getElementById("ctxRename");
	const ctxExport = document.getElementById("ctxExport");
	const ctxDelete = document.getElementById("ctxDelete");
	let ctxNodeId = null;

	window.addEventListener("click", () => contextMenu.classList.add("hidden"));
	if (ctxNewFile) ctxNewFile.onclick = () => { const tid = ctxNodeId; contextMenu.classList.add("hidden"); if (tid) addFile(tid); };
	if (ctxNewFolder) ctxNewFolder.onclick = () => { const tid = ctxNodeId; contextMenu.classList.add("hidden"); if (tid) addFolder(tid); };
	ctxRename.onclick = () => { if (ctxNodeId) renameNode(ctxNodeId); contextMenu.classList.add("hidden"); };
	ctxExport.onclick = () => { if (ctxNodeId) exportFolder(ctxNodeId); contextMenu.classList.add("hidden"); };
	ctxDelete.onclick = () => { if (ctxNodeId) deleteNode(ctxNodeId); contextMenu.classList.add("hidden"); };

	// ============================================================
	// COLLAPSIBLE SECTIONS
	// ============================================================
	window.toggleSection = function (id) {
		const sec = document.getElementById(id);
		const chv = document.getElementById(id + "Chevron");
		if (!sec) return;
		const collapsed = sec.classList.toggle("collapsed");
		if (chv) chv.style.transform = collapsed ? "rotate(-90deg)" : "";
	};

	// ============================================================
	// THEME / FONT
	// ============================================================
	window.toggleWordWrap = function () {
		isWordWrap = !isWordWrap;
		applyWordWrapUI();
		if (!isWordWrap) updateLineNumbers();
		if (activeWsId) saveWsConfig(activeWsId);
	};

	document.addEventListener("keydown", (e) => {
		if (e.altKey && e.key.toLowerCase() === "z") {
			e.preventDefault();
			toggleWordWrap();
		}
	});

	function applyWordWrapUI() {
		const appShellContainer = document.querySelector(".editor-container");
		const wrapBtn = document.getElementById("wrapToggle");
		if (appShellContainer) {
			appShellContainer.classList.toggle("word-wrap-active", isWordWrap);
		}
		if (wrapBtn) {
			wrapBtn.classList.toggle("active", isWordWrap);
		}
	}

	window.toggleTheme = function () {
		theme = theme === "light" ? "dark" : "light";
		localStorage.setItem("keeplocal_global_theme", theme);
		applyConfig();
		if (activeWsId) saveWsConfig(activeWsId);
	};

	window.changeFontSize = function (delta) {
		const MIN_FONT_SIZE = 10;
		const MAX_FONT_SIZE = 30;

		fontSize = Math.max(
			MIN_FONT_SIZE,
			Math.min(MAX_FONT_SIZE, fontSize + delta)
		);

		// Save current scroll position
		const scrollTop = editorTextarea?.scrollTop || 0;
		const scrollLeft = editorTextarea?.scrollLeft || 0;

		applyConfig();
		updateLineNumbers();

		// Rebuild highlighting after browser recalculates font metrics
		requestAnimationFrame(() => {
			updateCodeHighlighting();

			requestAnimationFrame(() => {
				const preEl = document.getElementById("codeHighlightPre");

				if (editorTextarea && preEl) {
					preEl.scrollTop = scrollTop;
					preEl.scrollLeft = scrollLeft;
				}

				if (lineNumbersEl) {
					lineNumbersEl.scrollTop = scrollTop;
				}
			});
		});

		if (activeWsId) {
			saveWsConfig(activeWsId);
		}
	};
	window.toggleSearchBar = function () {
		const wrapper = document.getElementById("searchBarWrapper");
		const input = document.getElementById("searchInput");
		if (!wrapper) return;
		const isHidden = wrapper.classList.toggle("hidden");
		if (!isHidden && input) {
			input.focus();
		} else if (isHidden && input) {
			input.value = "";
			input.blur();
			searchQuery = "";
			render();
		}
	};

	window.closeSearchBar = function () {
		const wrapper = document.getElementById("searchBarWrapper");
		const input = document.getElementById("searchInput");
		if (!wrapper) return;
		wrapper.classList.add("hidden");
		if (input) {
			input.value = "";
			input.blur();
			searchQuery = "";
			render();
		}
	};

	window.handleSearch = function () {
		searchQuery = document.getElementById("searchInput").value.toLowerCase();
		render();
	};

	const searchInputEl = document.getElementById("searchInput");
	if (searchInputEl) {
		searchInputEl.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				closeSearchBar();
			}
		});
	}

	// ============================================================
	// EDITOR TABS (VS Code Style)
	// ============================================================
	window.openTab = async function (id) {
		if (!id) return;
		selectedTreeId = id;
		explorerRootSelected = false;
		document.querySelectorAll(".file-item.folder-selected").forEach(x => x.classList.remove("folder-selected"));
		if (selectedId === id) {
			if (!openTabs.includes(id)) {
				openTabs.push(id);
				renderTabs();
			}
			return;
		}
		if (isOpenTabInProgress) return;
		isOpenTabInProgress = true;
		try {
			if (selectedId) {
				await autoSaveCurrentFile();
			}
			if (!openTabs.includes(id)) {
				openTabs.push(id);
			}
			selectedId = id;
			document.querySelectorAll(".file-item.active").forEach(x => x.classList.remove("active"));
			const activeEl = fileTreeEl?.querySelector(`[data-id="${id}"]`);
			if (activeEl) activeEl.classList.add("active");
			persistCurrent();
			renderTabs();
			await loadFile();
			updateBreadcrumbs();
			if (window.innerWidth <= 768 && window.closeMobileSidebar) {
				window.closeMobileSidebar();
			}
		} finally {
			isOpenTabInProgress = false;
		}
	};

	window.closeTab = async function (id, event) {
		if (event) event.stopPropagation();
		if (selectedId === id) {
			await autoSaveCurrentFile();
		}

		const idx = openTabs.indexOf(id);
		if (idx !== -1) {
			openTabs.splice(idx, 1);
		}

		if (selectedId === id) {
			if (openTabs.length > 0) {
				const nextId = openTabs[Math.min(idx, openTabs.length - 1)];
				selectedId = nextId;
			} else {
				selectedId = null;
			}
			if (selectedTreeId === id) {
				selectedTreeId = selectedId;
			}
			await loadFile();
		}

		persistCurrent();
		render();
	};

	window.selectTab = async function (id) {
		await openTab(id);
	};

	function getPeersForNode(node) {
		const mgr = window.KeepLocalCollabManager;
		if (!mgr || !mgr.isActive() || mgr.getScope() !== "workspace") return [];
		const peers = mgr.getPeersList ? mgr.getPeersList() : [];
		if (!peers.length) return [];

		if (node.type === "file") {
			return peers.filter(p => {
				const pFileId = p.activeFile?.id || p.cursor?.fileId || "";
				const pFileName = p.activeFile?.name || p.cursor?.fileName || "";
				return pFileId ? pFileId === node.id : (pFileName && pFileName === node.name);
			});
		}

		// When collapsed, surface peers working inside nested files
		if (node.type === "folder" && !node.isOpen && Array.isArray(node.children)) {
			const matches = [];
			const walk = (children) => {
				for (const c of children) {
					if (c.type === "file") {
						for (const p of peers) {
							const pFileId = p.activeFile?.id || p.cursor?.fileId || "";
							const pFileName = p.activeFile?.name || p.cursor?.fileName || "";
							if (pFileId ? pFileId === c.id : (pFileName && pFileName === c.name)) {
								matches.push({ ...p, _folderFileName: c.name });
							}
						}
					} else if (c.type === "folder" && Array.isArray(c.children)) {
						walk(c.children);
					}
				}
			};
			walk(node.children);
			return matches;
		}
		return [];
	}

	function updateInlinePeerGroup(container, peerList) {
		if (!container) return;
		const now = Date.now();
		const sig = peerList.map(p => {
			const editing = p.cursor && (now - (p.cursor.updatedAt || 0) < 12000) ? 1 : 0;
			return `${p.peerId}:${p.name}:${p.color}:${editing}:${p._folderFileName || ""}`;
		}).join("|");
		if (container.dataset.sig === sig) return;
		container.dataset.sig = sig;
		container.innerHTML = "";

		if (!peerList.length) {
			container.classList.add("hidden");
			return;
		}
		container.classList.remove("hidden");

		const maxVisible = 3;
		peerList.slice(0, maxVisible).forEach(p => {
			const isEditing = !!(p.cursor && (now - (p.cursor.updatedAt || 0) < 12000));
			const dot = document.createElement("span");
			dot.className = `collab-inline-dot${isEditing ? " is-editing" : ""}`;
			dot.style.background = p.color || "#3b82f6";
			dot.textContent = (p.name || "P").trim().charAt(0).toUpperCase();
			const targetFile = p._folderFileName || p.activeFile?.name || p.cursor?.fileName || "";
			dot.title = targetFile
				? `${p.name || "Peer"} is ${isEditing ? "editing" : "viewing"} ${targetFile}`
				: `${p.name || "Peer"}`;
			container.appendChild(dot);
		});

		if (peerList.length > maxVisible) {
			const more = document.createElement("span");
			more.className = "collab-inline-more";
			more.textContent = `+${peerList.length - maxVisible}`;
			more.title = peerList.map(p => p.name || "Peer").join(", ");
			container.appendChild(more);
		}
	}

	function refreshCollabPresenceUI() {
		if (fileTreeEl) {
			fileTreeEl.querySelectorAll(".file-item[data-id]").forEach(el => {
				const id = el.getAttribute("data-id");
				const node = id ? findNode(files, id) : null;
				const span = el.querySelector(".collab-inline-peers");
				if (node && span) updateInlinePeerGroup(span, getPeersForNode(node));
			});
		}
		if (tabsListEl) {
			tabsListEl.querySelectorAll(".tab-item[data-id]").forEach(tab => {
				const id = tab.getAttribute("data-id");
				const node = id ? findNode(files, id) : null;
				const span = tab.querySelector(".collab-inline-peers");
				if (node && span) updateInlinePeerGroup(span, getPeersForNode(node));
			});
		}
	}

	function renderTabs() {
		if (!tabsListEl) return;
		tabsListEl.innerHTML = "";

		// Filter out deleted file IDs
		openTabs = openTabs.filter(id => !!findNode(files, id));

		// Auto-open selectedId tab if not present
		if (selectedId && findNode(files, selectedId)?.type === "file" && !openTabs.includes(selectedId)) {
			openTabs.push(selectedId);
		}

		const tabsBar = document.getElementById("editorTabsBar");
		if (tabsBar) {
			tabsBar.classList.toggle("hidden", openTabs.length === 0);
		}

		openTabs.forEach(id => {
			const node = findNode(files, id);
			if (!node || node.type !== "file") return;

			const tab = document.createElement("div");
			const isActive = id === selectedId;
			tab.className = `tab-item${isActive ? " active" : ""}`;
			tab.setAttribute("data-id", id);

			tab.innerHTML = `
				<i data-lucide="${getIcon(node)}" size="14" class="tab-icon"></i>
				<span class="tab-title">${escHtml(node.name)}</span>
				<span class="collab-inline-peers hidden"></span>
				<span class="tab-close" title="Close (Middle Click / Cross)" onclick="closeTab('${id}', event)">
					<i data-lucide="x" size="12"></i>
				</span>
			`;
			updateInlinePeerGroup(tab.querySelector(".collab-inline-peers"), getPeersForNode(node));

			tab.onclick = () => selectTab(id);
			tab.onauxclick = (e) => {
				if (e.button === 1) { // Middle click to close tab
					e.preventDefault();
					closeTab(id, e);
				}
			};

			tabsListEl.appendChild(tab);
		});

		if (window.lucide) window.lucide.createIcons();
	}

	// ============================================================
	// RENDER FILE TREE
	// ============================================================
	function render() {
		fileTreeEl.innerHTML = "";
		if (files.length === 0) {
			const em = document.createElement("div");
			em.className = "empty-state";
			em.innerHTML = `<i data-lucide="file-plus" size="22"></i><p>No files yet</p><small>Press <b>Alt+N</b> or click + to create a note</small>`;
			fileTreeEl.appendChild(em);
		} else {
			renderTree(files, fileTreeEl, 0);
		}
		renderTabs();
		updateBreadcrumbs();
		updateCollapseFoldersBtnState();
		if (window.lucide) window.lucide.createIcons();
	}

	function renderTree(nodes, container, depth) {
		for (const node of nodes) {
			let show = true, hasChild = false, nameMatches = false;
			if (searchQuery) {
				if (node.type === "file") {
					show = node.name.toLowerCase().includes(searchQuery) || (typeof node.content === "string" && node.content.toLowerCase().includes(searchQuery));
				} else {
					nameMatches = node.name.toLowerCase().includes(searchQuery);
					hasChild = checkMatchingChild(node, searchQuery);
					show = nameMatches || hasChild;
				}
			}
			if (!show) continue;

			const el = document.createElement("div");
			el.className = "file-item" + (node.id === selectedId ? " active" : "") + (node.type === "folder" && node.id === selectedTreeId && !explorerRootSelected ? " folder-selected" : "");
			el.setAttribute("data-id", node.id);
			if (node.type === "file") {
				el.setAttribute("data-ext", (node.name.split(".").pop() || "").toLowerCase());
			}
			el.setAttribute("tabindex", "0");
			el.setAttribute("role", "treeitem");
			el.draggable = true;
			el.style.paddingLeft = (10 + depth * 14) + "px";

			// Drag
			el.ondragstart = (e) => { draggedId = node.id; el.classList.add("dragging"); e.dataTransfer.setData("text/plain", node.id); e.stopPropagation(); };
			el.ondragend = () => { el.classList.remove("dragging"); draggedId = null; };
			el.ondragover = (e) => { e.preventDefault(); if (draggedId !== node.id) el.classList.add("drag-over"); };
			el.ondragleave = () => el.classList.remove("drag-over");
			el.ondrop = async (e) => {
				e.preventDefault();
				e.stopPropagation();
				el.classList.remove("drag-over");
				if (e.dataTransfer?.files?.length) {
					await importUploadedFiles(e.dataTransfer.files, node.type === "folder" ? node.id : null);
					return;
				}
				if (draggedId) moveNode(draggedId, node.id);
			};

			// Icon
			const icon = document.createElement("span");
			icon.className = "icon";
			icon.innerHTML = `<i data-lucide="${getIcon(node)}" size="15"></i>`;
			el.appendChild(icon);

			// Name
			const nameSpan = document.createElement("span");
			nameSpan.className = "item-name";
			nameSpan.textContent = node.name;
			el.appendChild(nameSpan);

			// Collab peer location indicators
			const peersSpan = document.createElement("span");
			peersSpan.className = "collab-inline-peers hidden";
			el.appendChild(peersSpan);
			updateInlinePeerGroup(peersSpan, getPeersForNode(node));

			// Actions
			const acts = document.createElement("div");
			acts.className = "actions";
			if (node.type === "folder") {
				acts.innerHTML = `
					<span class="action-btn" title="New File" onclick="event.stopPropagation(); addFile('${node.id}')"><i data-lucide="file-plus" size="13"></i></span>
					<span class="action-btn" title="New Folder" onclick="event.stopPropagation(); addFolder('${node.id}')"><i data-lucide="folder-plus" size="13"></i></span>
					<span class="action-btn" title="Rename" onclick="event.stopPropagation(); renameNode('${node.id}')"><i data-lucide="pencil" size="13"></i></span>
					<span class="action-btn action-btn-danger" title="Delete" onclick="event.stopPropagation(); deleteNode('${node.id}')"><i data-lucide="trash-2" size="13"></i></span>
				`;
			} else {
				acts.innerHTML = `
					<span class="action-btn" title="Rename" onclick="event.stopPropagation(); renameNode('${node.id}')"><i data-lucide="pencil" size="13"></i></span>
					<span class="action-btn action-btn-danger" title="Delete" onclick="event.stopPropagation(); deleteNode('${node.id}')"><i data-lucide="trash-2" size="13"></i></span>
				`;
			}
			el.appendChild(acts);

			// Click
			el.onclick = async (e) => {
				if (e.target.closest(".action-btn")) return;
				if (node.type === "folder") {
					selectedTreeId = node.id;
					explorerRootSelected = false;
					fileTreeEl?.querySelectorAll(".file-item.folder-selected").forEach(x => x.classList.remove("folder-selected"));
					el.classList.add("folder-selected");
					node.isOpen = !node.isOpen;
					persistCurrent();
					updateCollapseFoldersBtnState();
					// In-place DOM toggle without full tree re-render
					const iconWrap = el.querySelector(".icon");
					if (iconWrap && window.lucide) {
						iconWrap.innerHTML = `<i data-lucide="${node.isOpen ? 'folder-open' : 'folder'}" size="15"></i>`;
						window.lucide.createIcons();
					}
					const childSubTree = el.nextElementSibling;
					if (childSubTree && childSubTree.classList.contains("folder-children")) {
						childSubTree.style.display = node.isOpen ? "block" : "none";
						refreshCollabPresenceUI();
					} else {
						render();
					}
				} else {
					await openTab(node.id);
				}
			};
			el.onkeydown = (e) => {
				if (e.target !== el) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					el.click();
				}
			};

			// Right-click
			el.oncontextmenu = (e) => {
				e.preventDefault();
				ctxNodeId = node.id;
				if (node.type === "folder") {
					selectedTreeId = node.id;
					explorerRootSelected = false;
					fileTreeEl?.querySelectorAll(".file-item.folder-selected").forEach(x => x.classList.remove("folder-selected"));
					el.classList.add("folder-selected");
				}
				ctxExport.style.display = node.type === "folder" ? "flex" : "none";
				let top = e.clientY, left = e.clientX;
				if (top + 180 > window.innerHeight) top = Math.max(8, window.innerHeight - 180);
				if (left + 170 > window.innerWidth) left = Math.max(8, window.innerWidth - 170);
				contextMenu.style.top = top + "px";
				contextMenu.style.left = left + "px";
				contextMenu.classList.remove("hidden");
			};

			container.appendChild(el);

			if (node.children) {
				const childrenGroup = document.createElement("div");
				childrenGroup.className = "folder-children";
				if (!node.isOpen && (!searchQuery || !hasChild)) {
					childrenGroup.style.display = "none";
				}
				renderTree(node.children, childrenGroup, depth + 1);
				container.appendChild(childrenGroup);
			}
		}
	}

	function getIcon(node) {
		if (node.type === "folder") return node.isOpen ? "folder-open" : "folder";
		const ext = node.name.split(".").pop()?.toLowerCase();
		const m = {
			md: "file-text", txt: "file-text", js: "file-code", ts: "file-code", jsx: "file-code",
			tsx: "file-code", html: "file-code", css: "file-code", json: "braces", yaml: "file-code",
			yml: "file-code", toml: "file-code", py: "file-code", go: "file-code", sh: "terminal",
			bash: "terminal", sql: "database",
			pdf: "file-text", doc: "file-text", docx: "file-text", odt: "file-text", rtf: "file-text",
			xls: "table", xlsx: "table", ods: "table", csv: "table", tsv: "table",
			ppt: "presentation", pptx: "presentation", odp: "presentation",
			mp3: "music", wav: "music", ogg: "music", m4a: "music", flac: "music",
			mp4: "film", webm: "film", mov: "film",
			png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", svg: "image",
			bmp: "image", ico: "image", avif: "image"
		};
		return m[ext] || "file";
	}

	function checkMatchingChild(folder, q) {
		if (!folder.children) return false;
		return folder.children.some(c =>
			c.type === "file"
				? c.name.toLowerCase().includes(q) || (typeof c.content === "string" && c.content.toLowerCase().includes(q))
				: (c.name.toLowerCase().includes(q) || checkMatchingChild(c, q))
		);
	}

	function updateBreadcrumbs() {
		breadcrumbEl.innerHTML = "";
		const path = getPath(selectedId);
		path.forEach(n => {
			const span = document.createElement("span");
			span.className = "breadcrumb-item";
			span.textContent = n.name;
			span.onclick = async () => {
				if (selectedId === n.id) return;
				if (n.type === "file") {
					await openTab(n.id);
				} else {
					n.isOpen = true;
					persistCurrent();
					render();
				}
			};
			breadcrumbEl.appendChild(span);
		});
	}

	// ============================================================
	// EDITOR.JS MARKDOWN BRIDGE (Delegated to KeepLocalMarkdown)
	// ============================================================
	function sanitizeUrl(url) {
		return KeepLocalMarkdown.sanitizeUrl(url);
	}

	function parseStandaloneImage(str) {
		return KeepLocalMarkdown.parseStandaloneImage(str);
	}

	function replaceMarkdownLinksAndImages(text, sanitizeUrlFn) {
		return KeepLocalMarkdown.replaceMarkdownLinksAndImages(text, sanitizeUrlFn);
	}

	async function compressDataUrl(dataUrl, maxWidth = 1200, maxHeight = 1200, quality = 0.78) {
		return KeepLocalMarkdown.compressDataUrl(dataUrl, maxWidth, maxHeight, quality);
	}

	async function compressImageFile(file, maxWidth = 1200, maxHeight = 1200, quality = 0.78) {
		return KeepLocalMarkdown.compressImageFile(file, maxWidth, maxHeight, quality);
	}

	function textToBlocks(text) {
		return KeepLocalMarkdown.textToBlocks(text);
	}

	window.textToBlocks = textToBlocks;

	function md2h(s) {
		return KeepLocalMarkdown.md2h(s);
	}

	function h2md(s) {
		return KeepLocalMarkdown.h2md(s);
	}

	function blocksToText(data) {
		return KeepLocalMarkdown.blocksToText(data);
	}

	window.blocksToText = blocksToText;

	// ============================================================
	// EDITOR.JS
	// ============================================================
	window.switchEditorMode = async function (mode) {
		const f = selectedId ? findNode(files, selectedId) : null;
		const hasFile = !!(f && f.type === "file");
		const isMarkdown = hasFile && isMarkdownFile(f?.name);
		if (!isMarkdown) return;
		if (editorMode === mode) return;
		await autoSaveCurrentFile();
		editorMode = mode;
		try { localStorage.setItem("keeplocal_editor_mode", mode); } catch (_) { }
		updateEditorModeUI();
		if (activeWsId) saveWsConfig(activeWsId);
		await loadFile();
		if (mode === "plain" && editorTextarea && !editorTextarea.disabled) {
			editorTextarea.focus();
			updateCursor();
		}
	};

	function applyBlockTightFlags(blocks) {
		if (!Array.isArray(blocks)) return;
		const holderEl = document.getElementById("editorjs-holder") || editorjsWrapper;
		const domBlocks = holderEl ? Array.from(holderEl.querySelectorAll(".ce-block")) : [];
		domBlocks.forEach((el, idx) => {
			if (blocks[idx]?.data?.tight) {
				el.dataset.tight = "1";
			} else {
				delete el.dataset.tight;
			}
		});
	}

	async function saveEditorBlocks(instance) {
		const d = await instance.save();
		if (d && Array.isArray(d.blocks)) {
			const holderEl = document.getElementById("editorjs-holder") || editorjsWrapper;
			const domBlocks = holderEl ? Array.from(holderEl.querySelectorAll(".ce-block")) : [];
			d.blocks.forEach((b, idx) => {
				if (b.type === "paragraph") {
					const el = (b.id && holderEl?.querySelector(`.ce-block[data-id="${b.id}"]`)) || domBlocks[idx];
					if (el && el.dataset.tight === "1") {
						b.data = b.data || {};
						b.data.tight = true;
					}
				}
			});
		}
		return d;
	}

	let editorRenderQueue = Promise.resolve();
	function runEditorRender(taskFn) {
		const next = editorRenderQueue.then(() => taskFn(), () => taskFn());
		editorRenderQueue = next.catch(() => { });
		return next;
	}

	async function initOrUpdateEditorJs(content) {
		return runEditorRender(async () => {
			const blocks = textToBlocks(content);
			if (editorInstance) {
				try {
					await editorInstance.isReady;
					await editorInstance.render({ blocks });
					applyBlockTightFlags(blocks);
					return;
				} catch (e) {
					try { editorInstance.destroy(); } catch (_) { }
					editorInstance = null;
				}
			}
			await createEditorJsInstance(blocks);
			applyBlockTightFlags(blocks);
		});
	}

	async function createEditorJsInstance(blocks) {
		if (typeof EditorJS === "undefined") return;
		editorjsWrapper.innerHTML = "";
		const holder = document.createElement("div");
		holder.id = "editorjs-holder";
		editorjsWrapper.appendChild(holder);

		const tools = {};
		tools.paragraph = { config: { preserveBlank: true }, inlineToolbar: true };
		if (typeof Header !== "undefined") {
			tools.header = {
				class: Header,
				config: {
					placeholder: "Heading",
					levels: [1, 2, 3, 4, 5, 6],
					defaultLevel: 2
				},
				inlineToolbar: true
			};
		}
		const ListTool = typeof NestedList !== "undefined" ? NestedList : (typeof List !== "undefined" ? List : null);
		if (ListTool) tools.list = { class: ListTool, inlineToolbar: true };
		if (typeof Checklist !== "undefined") tools.checklist = { class: Checklist, inlineToolbar: true };
		if (typeof Quote !== "undefined") {
			class CustomQuoteTool extends Quote {
				render() {
					const container = super.render();
					const textEl = container.querySelector(`.${this.css.text}`);
					const captionEl = container.querySelector(`.${this.css.caption}`);

					const handleKeydown = (e) => {
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							document.execCommand("insertLineBreak");
							return;
						}
						if (e.key === "Backspace") {
							const targetEl = e.currentTarget;
							const sel = window.getSelection();
							if (!sel || !sel.rangeCount) return;
							const range = sel.getRangeAt(0);
							try {
								const preRange = document.createRange();
								preRange.setStart(targetEl, 0);
								preRange.setEnd(range.startContainer, range.startOffset);
								const preText = preRange.toString();
								if (preText.length > 0 || (range.startContainer !== targetEl && targetEl.firstChild && range.startContainer !== targetEl.firstChild)) {
									e.stopPropagation();
								}
							} catch (_) { }
						}
					};

					textEl?.addEventListener("keydown", handleKeydown, true);
					captionEl?.addEventListener("keydown", handleKeydown, true);
					return container;
				}
			}
			tools.quote = { class: CustomQuoteTool, inlineToolbar: true };
		}
		if (typeof Warning !== "undefined") {
			class CustomWarningTool extends Warning {
				static get toolbox() {
					return {
						icon: Warning.toolbox.icon,
						title: "Callout"
					};
				}
			}
			tools.warning = {
				class: CustomWarningTool,
				inlineToolbar: true,
				config: {
					titlePlaceholder: "Title",
					messagePlaceholder: "Message"
				}
			};
		}
		if (typeof Delimiter !== "undefined") {
			class CustomDelimiterTool extends Delimiter {
				static get toolbox() {
					return {
						icon: Delimiter.toolbox.icon,
						title: "Divider"
					};
				}
			}
			tools.delimiter = { class: CustomDelimiterTool };
		}
		if (typeof SimpleImage !== "undefined") {
			class CustomImageTool extends SimpleImage {
				static get toolbox() {
					return {
						icon: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
						title: "Image"
					};
				}
				constructor({ data, config, api, readOnly }) {
					super({ data, config, api, readOnly });
					this._originalUrl = data?.url || "";
					this._servingResolvedUrl = false;
				}
				get data() {
					if (this._servingResolvedUrl) {
						return {
							...this._data,
							url: resolveAttachmentUrl(this._originalUrl || this._data?.url || "")
						};
					}
					return {
						...this._data,
						url: this._originalUrl || this._data?.url || ""
					};
				}
				set data(val) {
					if (!val) return;
					if (typeof val.url !== "undefined") {
						if (!val.url.startsWith("blob:") || !this._originalUrl) {
							this._originalUrl = val.url;
						}
					}
					const targetUrl = this._originalUrl || val.url || "";
					const resolved = resolveAttachmentUrl(targetUrl);
					this._data = Object.assign({}, this._data, val, { url: targetUrl });
					if (this.nodes?.image) {
						if (resolved) {
							this.nodes.image.src = resolved;
						} else {
							this.nodes.image.removeAttribute("src");
						}
					}
					if (this.nodes?.caption && typeof val.caption !== "undefined") {
						this.nodes.caption.innerHTML = val.caption;
					}
				}
				_cleanWrapperInputs() {
					if (!this.nodes?.wrapper) return;
					const urlInput = this.nodes.wrapper.querySelector(".ce-image-url-input");
					if (urlInput) urlInput.remove();
					const errBox = this.nodes.wrapper.querySelector(".ce-image-error-box");
					if (errBox) errBox.remove();
				}
				async onDropHandler(file) {
					const relPath = await saveImageToAttachments(file);
					this._originalUrl = relPath;
					this._cleanWrapperInputs();
					return { url: relPath, caption: file.name || "image" };
				}
				async onPaste(e) {
					this._cleanWrapperInputs();
					switch (e.type) {
						case "tag": {
							const src = e.detail?.data?.src || "";
							if (src.startsWith("data:image/")) {
								const relPath = await saveImageToAttachments(src);
								this._originalUrl = relPath;
								this.data = { url: relPath };
							} else if (/^https?:\/\//i.test(src)) {
								const relPath = await fetchAndSaveImageAttachment(src);
								this._originalUrl = relPath;
								this.data = { url: relPath };
							} else if (src) {
								this._originalUrl = src;
								this.data = { url: src };
							}
							break;
						}
						case "pattern": {
							const url = e.detail?.data || "";
							if (/^https?:\/\//i.test(url)) {
								const relPath = await fetchAndSaveImageAttachment(url);
								this._originalUrl = relPath;
								this.data = { url: relPath };
							} else if (url) {
								this._originalUrl = url;
								this.data = { url };
							}
							break;
						}
						case "file": {
							const file = e.detail?.file;
							if (file) {
								const relPath = await saveImageToAttachments(file);
								this._originalUrl = relPath;
								this.data = { url: relPath, caption: file.name || "image" };
							}
							break;
						}
						default:
							super.onPaste(e);
					}
				}
				save(blockContent) {
					const captionEl = blockContent?.querySelector(`.${this.CSS.caption}`) || blockContent?.querySelector('[contenteditable]');
					let url = this._originalUrl || (this.data?.url ? this.data.url : "");
					if (url && url.startsWith("blob:") && typeof attachmentBlobUrlMap !== "undefined") {
						for (const [key, blobUrl] of attachmentBlobUrlMap.entries()) {
							if (blobUrl === url && key.startsWith("attachments/")) {
								url = key;
								break;
							}
						}
					}
					if (url && /^https?:\/\//i.test(url)) {
						const attMatch = url.match(/\/attachments\/([^/?#]+)/i);
						if (attMatch) {
							const leaf = decodeURIComponent(attMatch[1]);
							const attachmentsFolder = files.find(n => n.type === "folder" && n.name.toLowerCase() === "attachments");
							if (attachmentsFolder?.children?.some(c => c.name.toLowerCase() === leaf.toLowerCase())) {
								url = `attachments/${leaf}`;
							}
						}
					}
					return {
						url,
						caption: captionEl ? captionEl.innerHTML : (this.data?.caption || ""),
						withBorder: !!this.data?.withBorder,
						withBackground: !!this.data?.withBackground,
						stretched: !!this.data?.stretched,
						tight: !!this.data?.tight
					};
				}
				_acceptTuneView() {
					this.tunes.forEach(tune => {
						if (this.nodes?.imageHolder) {
							const cls = this.CSS.imageHolder + "--" + tune.name.replace(/([A-Z])/g, t => `-${t[0].toLowerCase()}`);
							this.nodes.imageHolder.classList.toggle(cls, !!this.data[tune.name]);
						}
						if (tune.name === "stretched" && typeof this.api?.blocks?.getBlockByIndex === "function") {
							try {
								const totalBlocks = typeof this.api.blocks.getBlocksCount === "function" ? this.api.blocks.getBlocksCount() : 0;
								let block = null;
								if (typeof this.blockIndex === "number" && this.blockIndex >= 0 && this.blockIndex < totalBlocks) {
									block = this.api.blocks.getBlockByIndex(this.blockIndex);
								} else if (typeof this.api.blocks.getCurrentBlockIndex === "function") {
									const curIdx = this.api.blocks.getCurrentBlockIndex();
									if (curIdx >= 0 && curIdx < totalBlocks) {
										block = this.api.blocks.getBlockByIndex(curIdx);
									}
								}
								if (block && typeof block.stretched !== "undefined") {
									block.stretched = !!this.data.stretched;
								}
							} catch (_) { }
						}
					});
				}
				_showUrlInput(container) {
					if (!container) return;
					const existingInput = container.querySelector(".ce-image-url-input");
					if (existingInput) return;

					const urlInput = document.createElement("input");
					urlInput.className = "cdx-input ce-image-url-input";
					urlInput.placeholder = "Paste image URL or image file and press Enter…";
					urlInput.style.cssText = "margin-bottom: 8px;";
					urlInput.addEventListener("keydown", async (e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							const val = urlInput.value.trim();
							if (val) {
								let finalUrl = val;
								if (val.startsWith("data:image/")) {
									finalUrl = await saveImageToAttachments(val);
								} else if (/^https?:\/\//i.test(val)) {
									finalUrl = await fetchAndSaveImageAttachment(val);
								}
								this._originalUrl = finalUrl;
								urlInput.remove();
								this.data = { url: finalUrl, caption: this.data?.caption || "" };
								if (typeof autoSaveCurrentFile === "function") {
									await autoSaveCurrentFile();
								}
							}
						}
					});
					urlInput.addEventListener("paste", async (e) => {
						const items = e.clipboardData?.items;
						if (!items) return;
						for (let i = 0; i < items.length; i++) {
							if (items[i].type && items[i].type.startsWith("image/")) {
								const file = items[i].getAsFile();
								if (file) {
									e.preventDefault();
									e.stopPropagation();
									const relPath = await saveImageToAttachments(file);
									this._originalUrl = relPath;
									this._cleanWrapperInputs();
									this.data = { url: relPath, caption: file.name || "image" };
									if (typeof autoSaveCurrentFile === "function") {
										await autoSaveCurrentFile();
									}
									return;
								}
							}
						}
					});
					container.prepend(urlInput);
					setTimeout(() => urlInput.focus(), 50);
				}
				render() {
					const origUrl = this._originalUrl || this.data?.url || "";
					this._originalUrl = origUrl;
					const resolvedUrl = resolveAttachmentUrl(origUrl);

					this._servingResolvedUrl = true;
					const container = super.render();
					this._servingResolvedUrl = false;
					if (container) {
						container.dataset.origUrl = origUrl;
					}

					// Add error and timeout handling so image never spins forever
					const attachErrorHandler = () => {
						if (!this.nodes?.image) return;
						const imgEl = this.nodes.image;

						const showError = () => {
							const loader = container.querySelector(`.${this.CSS.loading}`);
							if (loader) loader.remove();
							container.classList.remove(this.CSS.loading);

							// Attempt auto-healing from local attachments if filename matches
							const rawUrl = this._originalUrl || "";
							try {
								const leaf = (rawUrl.split("/").pop() || "").split("?")[0].split("#")[0];
								if (leaf && isImageFile(leaf)) {
									const decLeaf = decodeURIComponent(leaf);
									const resolved = resolveAttachmentUrl(decLeaf);
									if (resolved && resolved !== imgEl.src) {
										this._originalUrl = `attachments/${decLeaf}`;
										this.data = { ...this.data, url: `attachments/${decLeaf}` };
										imgEl.src = resolved;
										return;
									}
								}
							} catch (_) { }

							if (!container.querySelector(".ce-image-error-box")) {
								const errorBox = document.createElement("div");
								errorBox.className = "ce-image-error-box";
								errorBox.style.cssText = "display:flex; align-items:center; gap:8px; padding:10px 14px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:6px; color:var(--text-danger, #ef4444); font-size:12px; margin:8px 0; flex-wrap:wrap;";
								const displayUrl = (this._originalUrl || "").length > 60 ? ((this._originalUrl || "").slice(0, 60) + "…") : (this._originalUrl || "image");
								errorBox.innerHTML = `
									<div style="display:flex; align-items:center; gap:8px; flex:1; min-width:200px;">
										<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="14" y2="16"/></svg>
										<span>Unable to load image: <code style="font-size:11px; word-break:break-all;">${escHtml(displayUrl)}</code></span>
									</div>
								`;

								const btnGroup = document.createElement("div");
								btnGroup.style.cssText = "display:flex; align-items:center; gap:6px; margin-left:auto;";

								const replaceBtn = document.createElement("button");
								replaceBtn.type = "button";
								replaceBtn.className = "ce-image-replace-btn";
								replaceBtn.textContent = "Replace Image…";
								replaceBtn.style.cssText = "padding:4px 10px; font-size:11px; font-weight:500; background:var(--bg-secondary, #2a2d37); border:1px solid var(--border-color, #444); border-radius:4px; color:var(--text-primary, #fff); cursor:pointer; white-space:nowrap;";
								replaceBtn.addEventListener("click", () => {
									const fileInput = document.createElement("input");
									fileInput.type = "file";
									fileInput.accept = "image/*";
									fileInput.onchange = async () => {
										const file = fileInput.files?.[0];
										if (!file) return;
										const relPath = await saveImageToAttachments(file);
										this._originalUrl = relPath;
										this._cleanWrapperInputs();
										this.data = { url: relPath, caption: this.data?.caption || file.name || "image" };
										if (typeof autoSaveCurrentFile === "function") {
											await autoSaveCurrentFile();
										}
									};
									fileInput.click();
								});
								btnGroup.appendChild(replaceBtn);

								const editUrlBtn = document.createElement("button");
								editUrlBtn.type = "button";
								editUrlBtn.className = "ce-image-edit-url-btn";
								editUrlBtn.textContent = "Edit URL";
								editUrlBtn.style.cssText = "padding:4px 8px; font-size:11px; background:transparent; border:1px solid var(--border-color, #444); border-radius:4px; color:var(--text-secondary, #aaa); cursor:pointer; white-space:nowrap;";
								editUrlBtn.addEventListener("click", () => {
									errorBox.remove();
									this._showUrlInput(container);
								});
								btnGroup.appendChild(editUrlBtn);

								errorBox.appendChild(btnGroup);
								container.appendChild(errorBox);
							}
							if (this.nodes.caption && !container.contains(this.nodes.caption)) {
								container.appendChild(this.nodes.caption);
							}
						};

						imgEl.addEventListener("error", showError);
						imgEl.addEventListener("load", () => {
							container.querySelector(".ce-image-error-box")?.remove();
							container.querySelector(".ce-image-url-input")?.remove();
						});

						if (origUrl) {
							if (!resolvedUrl) {
								showError();
							} else {
								const timeoutId = setTimeout(() => {
									const loader = container.querySelector(`.${this.CSS.loading}`);
									if (loader) showError();
								}, 7000);
								imgEl.addEventListener("load", () => clearTimeout(timeoutId), { once: true });
							}
						}
					};

					attachErrorHandler();

					if (!origUrl) {
						this._showUrlInput(container);
					}
					return container;
				}
			}
			tools.image = { class: CustomImageTool, inlineToolbar: true };
		}
		if (typeof CodeTool !== "undefined") {
			class CustomCodeTool extends CodeTool {
				constructor({ data, config, api, readOnly }) {
					super({ data, config, api, readOnly });
					this._language = data && data.language ? data.language : "";
				}
				render() {
					const container = document.createElement("div");
					container.className = "ce-code-wrapper";
					const textarea = super.render();

					const langInput = document.createElement("input");
					langInput.className = "ce-code__lang-input";
					langInput.placeholder = "Language (e.g. js, python)";
					langInput.value = this._language || "";
					langInput.spellcheck = false;
					langInput.addEventListener("input", (e) => {
						this._language = e.target.value.trim();
					});

					container.appendChild(langInput);
					container.appendChild(textarea);
					return container;
				}
				save(blockContent) {
					const res = super.save(blockContent);
					const langInput = blockContent.querySelector(".ce-code__lang-input");
					if (langInput) {
						this._language = langInput.value.trim();
					}
					if (this._language) {
						res.language = this._language;
					}
					return res;
				}
			}
			tools.code = { class: CustomCodeTool };
		}
		if (typeof InlineCode !== "undefined") tools.inlineCode = { class: InlineCode };
		if (typeof Marker !== "undefined") tools.marker = { class: Marker };
		if (typeof Underline !== "undefined") tools.underline = { class: Underline };
		if (typeof Table !== "undefined") tools.table = { class: Table, inlineToolbar: true, config: { rows: 2, cols: 2 } };

		editorInstance = new EditorJS({
			holder: "editorjs-holder",
			autofocus: false,
			placeholder: "Start writing… or press / for blocks",
			data: { blocks },
			tools,
			onChange: async () => {
				if (isInitEditor) return;
				clearTimeout(editorSaveTimer);
				const editingId = editorLoadedFileId || selectedId;
				const isCollabActive = !!(window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive());
				const debounceDelay = isCollabActive ? 80 : 400;

				editorSaveTimer = setTimeout(async () => {
					if (!editingId || (selectedId !== editingId && editorLoadedFileId !== editingId)) return;
					const f = findNode(files, editingId);
					if (f?.type === "file" && editorInstance && editorMode === "block") {
						try {
							const d = await saveEditorBlocks(editorInstance);
							if (selectedId !== editingId && editorLoadedFileId !== editingId) return;
							f.content = blocksToText(d);
							if (editorTextarea) editorTextarea.value = f.content;
							persistCurrent();
							syncWorkspace(false);
							// Only push to collaboration CRDT when the edit originated from actual local user typing
							const isLocal = isLocalUserEditing || (Date.now() - lastLocalUserEditTime < 2500);
							if (isLocal && window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive()) {
								window.KeepLocalCollabManager.handleLocalInput(f.content);
								isLocalUserEditing = false;
							}
						} catch (_) { }
					}
				}, debounceDelay);
			}
		});
		window.editorInstance = editorInstance;
		try {
			await editorInstance.isReady;
		} catch (e) {
			console.warn("[KeepLocal] editorInstance.isReady error:", e);
		}
	}

	async function loadFile() {
		let file = findNode(files, selectedId);
		if (!file || file.type !== "file") {
			file = null;
		}

		editorLoadedFileId = null;
		isInitEditor = true;

		const imgViewer = document.getElementById("imageViewerWrapper");
		const docViewer = document.getElementById("docViewerWrapper");

		if (file) {
			const isImg = isImageFile(file.name);
			const isDoc = !isImg && isActiveDocumentView(file);
			const isMarkdown = !isImg && !isDoc && isMarkdownFile(file.name);

			if (!isDoc) {
				docViewer?.classList.add("hidden");
				window.KeepLocalViewer?.clearViewer?.();
			}

			if (isImg) {
				hideEditorLoading();
				if (modeSwitchGroup) modeSwitchGroup.classList.add("hidden");
				if (textControlsGroup) textControlsGroup.classList.add("hidden");
				if (modeBlockBtn) modeBlockBtn.disabled = true;
				if (modePlainBtn) modePlainBtn.disabled = true;
				if (editorEmptyState) editorEmptyState.classList.add("hidden");
				editorjsWrapper?.classList.add("hidden");
				plainWrapper?.classList.add("hidden");
				if (imgViewer) {
					imgViewer.classList.remove("hidden");
					loadImageInViewer(file);
				}
				editorLoadedFileId = file.id;
				if (editorStatusSpan) editorStatusSpan.textContent = "Image Viewer";
				if (cursorPosSpan) cursorPosSpan.textContent = file.name;
				isInitEditor = false;
				updateEditorModeUI();
				updateBreadcrumbs();
				return;
			}

			if (isDoc) {
				hideEditorLoading();
				if (modeSwitchGroup) modeSwitchGroup.classList.add("hidden");
				if (textControlsGroup) textControlsGroup.classList.add("hidden");
				if (modeBlockBtn) modeBlockBtn.disabled = true;
				if (modePlainBtn) modePlainBtn.disabled = true;
				if (editorEmptyState) editorEmptyState.classList.add("hidden");
				editorjsWrapper?.classList.add("hidden");
				plainWrapper?.classList.add("hidden");
				if (imgViewer) imgViewer.classList.add("hidden");
				if (docViewer) {
					docViewer.classList.remove("hidden");
					if (window.KeepLocalViewer?.renderDocument) {
						await window.KeepLocalViewer.renderDocument(docViewer, file);
						if (selectedId && selectedId !== file.id) return;
					}
				}
				editorLoadedFileId = file.id;
				const cat = getDocumentCategory(file.name);
				const labels = {
					pdf: "PDF Viewer",
					word: "Document Viewer",
					spreadsheet: "Spreadsheet Viewer",
					presentation: "Presentation Viewer",
					audio: "Audio Player",
					video: "Video Player"
				};
				if (editorStatusSpan) editorStatusSpan.textContent = labels[cat] || "Document Viewer";
				if (cursorPosSpan) cursorPosSpan.textContent = file.name;
				isInitEditor = false;
				updateEditorModeUI();
				updateBreadcrumbs();
				if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive() && typeof window.KeepLocalCollabManager.bindActiveFile === "function") {
					window.KeepLocalCollabManager.bindActiveFile(file.id);
				}
				return;
			}

			if (imgViewer) imgViewer.classList.add("hidden");
			if (textControlsGroup) textControlsGroup.classList.remove("hidden");

			const text = file.content || "";
			editorTextarea.value = text;
			editorTextarea.disabled = false;
			editorTextarea.placeholder = "Start typing...";

			const codeEl = document.getElementById("codeHighlightContent");
			if (codeEl) codeEl.innerHTML = ""; // prevent stale highlight flash

			if (modeSwitchGroup) {
				if (isMarkdown) {
					modeSwitchGroup.classList.remove("hidden");
				} else {
					modeSwitchGroup.classList.add("hidden");
				}
			}

			if (!isMarkdown) {
				// Code / non-markdown files must open in Raw mode to protect code structure
				if (modeBlockBtn) modeBlockBtn.disabled = true;
			} else {
				if (modeBlockBtn) modeBlockBtn.disabled = false;
			}
			if (modePlainBtn) modePlainBtn.disabled = false;

			if (editorEmptyState) editorEmptyState.classList.add("hidden");

			if (editorMode === "block" && isMarkdown) {
				editorjsWrapper.classList.remove("hidden");
				plainWrapper.classList.add("hidden");
				showEditorLoading("Loading note…");
				try {
					await initOrUpdateEditorJs(text);
				} catch (err) {
					console.warn("[KeepLocal] Error initializing block editor, falling back to Plain mode:", err);
					editorMode = "plain";
					updateEditorModeUI();
					plainWrapper.classList.remove("hidden");
					editorjsWrapper.classList.add("hidden");
				} finally {
					hideEditorLoading();
				}
			} else {
				hideEditorLoading();
				plainWrapper.classList.remove("hidden");
				editorjsWrapper.classList.add("hidden");
				if (editorTextarea && !editorTextarea.disabled) {
					setTimeout(() => {
						if (!modalOverlay?.classList.contains("active") && !helpModalOverlay?.classList.contains("active") && document.activeElement !== searchInputEl) {
							editorTextarea.focus();
							updateCursor();
						}
					}, 40);
				}
			}
			editorLoadedFileId = file.id;
			if (editorStatusSpan) editorStatusSpan.textContent = (editorMode === "block" && isMarkdown) ? "Block Mode" : "Raw Text";
			updateEditorModeUI();
			if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive() && typeof window.KeepLocalCollabManager.bindActiveFile === "function") {
				window.KeepLocalCollabManager.bindActiveFile(file.id);
			}
		} else {
			hideEditorLoading();
			window.KeepLocalViewer?.clearViewer?.();
			docViewer?.classList.add("hidden");
			if (editorEmptyState) {
				editorEmptyState.classList.remove("hidden");
				if (window.lucide) window.lucide.createIcons();
			}
			editorjsWrapper?.classList.add("hidden");
			plainWrapper?.classList.add("hidden");
			imgViewer?.classList.add("hidden");
			updateEditorModeUI();
			if (modeSwitchGroup) modeSwitchGroup.classList.add("hidden");
			if (textControlsGroup) textControlsGroup.classList.add("hidden");
			if (modeBlockBtn) modeBlockBtn.disabled = true;
			if (modePlainBtn) modePlainBtn.disabled = true;
			editorTextarea.value = "";
			editorTextarea.disabled = true;
			editorLoadedFileId = null;
			if (editorStatusSpan) editorStatusSpan.textContent = "No file open";
			if (cursorPosSpan) cursorPosSpan.textContent = "";
		}

		isInitEditor = false;
		updateLineNumbers();
		updateBreadcrumbs();
		if (isEffectivePlainMode(file)) {
			updateCodeHighlighting();
			const preEl = document.getElementById("codeHighlightPre");
			if (preEl && editorTextarea) {
				preEl.scrollTop = editorTextarea.scrollTop;
				preEl.scrollLeft = editorTextarea.scrollLeft;
			}
		}
	}
	if (typeof window !== "undefined") {
		window.loadFile = loadFile;
		window.__getFiles = () => files;
		window.__setSelectedId = (id) => { selectedId = id; };
		window.__getSelectedId = () => selectedId;
		window.__setEditorMode = (m) => { editorMode = m; };
	}

	window.toggleCsvTablePreview = async function () {
		const file = findNode(files, selectedId) || findNode(files, editorLoadedFileId);
		if (!file || file.type !== "file") return;
		const ext = file.name.split(".").pop()?.toLowerCase();
		if (ext !== "csv" && ext !== "tsv") return;
		if (csvPreviewFileId === file.id) {
			csvPreviewFileId = null;
			window.KeepLocalViewer?.clearViewer?.();
		} else {
			if (isEffectivePlainMode(file)) {
				const plainEditorEl = document.getElementById("plainEditor");
				if (plainEditorEl && editorLoadedFileId === file.id) {
					file.content = plainEditorEl.value;
					saveState();
				}
			}
			csvPreviewFileId = file.id;
		}
		await loadFile();
	};

	function isEffectivePlainMode(targetFile = null) {
		const f = targetFile || findNode(files, selectedId) || findNode(files, editorLoadedFileId);
		if (f && f.type === "file" && isActiveDocumentView(f)) {
			return false;
		}
		if (editorMode === "plain") return true;
		if (f && f.type === "file" && !isImageFile(f.name) && !isMarkdownFile(f.name)) {
			return true;
		}
		return !!(plainWrapper && !plainWrapper.classList.contains("hidden"));
	}

	// Sync overlay scroll
	function updateCodeHighlighting() {
		if (!isEffectivePlainMode()) return;
		const codeEl = document.getElementById("codeHighlightContent");
		const preEl = document.getElementById("codeHighlightPre");

		if (!codeEl || !editorTextarea || !preEl) return;

		// Hard reset first — prevents any stale Prism markup from a
		// previous file lingering behind the placeholder text.
		codeEl.innerHTML = "";

		if (!editorTextarea.value) {
			// Nothing typed — let the native placeholder show alone,
			// don't render anything in the highlight layer.
			return;
		}

		const file = findNode(files, selectedId) || findNode(files, editorLoadedFileId);
		const ext = file?.name
			? file.name.split(".").pop().toLowerCase()
			: "";

		const langMap = {
			js: "javascript",
			jsx: "jsx",
			ts: "typescript",
			tsx: "tsx",
			html: "html",
			css: "css",
			json: "json",
			py: "python",
			sh: "bash",
			bash: "bash",
			go: "go",
			rs: "rust",
			java: "java",
			c: "c",
			cpp: "cpp",
			h: "c",
			sql: "sql",
			yaml: "yaml",
			yml: "yaml",
			xml: "markup",
			md: "markdown",
			markdown: "markdown"
		};

		const lang = langMap[ext] || "clike";
		codeEl.className = `language-${lang}`;

		let val = editorTextarea.value;
		if (val.endsWith("\n")) val += " ";

		// If document contains large base64 images, mask them for Prism display so regex never freezes
		if (val.length > 40 * 1024 && val.includes("data:image/")) {
			val = val.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{80,}/g, "data:image/...;base64,[image-data]");
		}

		codeEl.textContent = val;

		const computed = getComputedStyle(editorTextarea);
		preEl.style.fontFamily = computed.fontFamily;
		preEl.style.fontSize = computed.fontSize;
		preEl.style.lineHeight = computed.lineHeight;
		preEl.style.letterSpacing = computed.letterSpacing;

		codeEl.style.fontFamily = computed.fontFamily;
		codeEl.style.fontSize = computed.fontSize;
		codeEl.style.lineHeight = computed.lineHeight;
		codeEl.style.letterSpacing = computed.letterSpacing;

		if (lineNumbersEl) {
			lineNumbersEl.style.lineHeight = computed.lineHeight;
		}

		// Don't run heavy Prism regex on massive documents (>250KB) to ensure silky-smooth typing
		if (val.length > 250 * 1024) return;

		if (typeof Prism !== "undefined") {
			try {
				Prism.highlightElement(codeEl);
			} catch (_) { }
		}
	}
	editorTextarea.addEventListener("scroll", () => {
		const preEl = document.getElementById("codeHighlightPre");
		if (preEl) {
			preEl.scrollTop = editorTextarea.scrollTop;
			preEl.scrollLeft = editorTextarea.scrollLeft;
		}
		if (lineNumbersEl) lineNumbersEl.scrollTop = editorTextarea.scrollTop;
	});

	// ============================================================
	// PLAIN TEXT HELPERS
	// ============================================================
	function updateLineNumbers() {
		if (!lineNumbersEl) return;
		const file = findNode(files, selectedId);
		if (!file || file.type !== "file") {
			lineNumbersEl.textContent = "";
			return;
		}
		const count = editorTextarea.value.split("\n").length;
		const nums = [];
		for (let i = 1; i <= count; i++) nums.push(i);
		lineNumbersEl.textContent = nums.join("\n");
	}
	function updateCursor() {
		const file = findNode(files, selectedId);
		if (!file || file.type !== "file") {
			if (cursorPosSpan) cursorPosSpan.textContent = "—";
			return;
		}
		const before = editorTextarea.value.substring(0, editorTextarea.selectionStart);
		const lines = before.split("\n");
		cursorPosSpan.textContent = `Ln ${lines.length}, Col ${lines[lines.length - 1].length + 1}`;
	}

	// Track active user keystrokes to prevent programmatic renders from triggering false collaboration syncs
	document.addEventListener("keydown", (e) => {
		const target = e.target;
		if (target && (target.id === "editor" || target.closest?.("#editorjs") || target.closest?.(".codex-editor") || target.closest?.(".ce-block"))) {
			isLocalUserEditing = true;
			lastLocalUserEditTime = Date.now();
		}
	}, true);

	document.addEventListener("input", (e) => {
		const target = e.target;
		if (target && (target.id === "editor" || target.closest?.("#editorjs") || target.closest?.(".codex-editor") || target.closest?.(".ce-block"))) {
			isLocalUserEditing = true;
			lastLocalUserEditTime = Date.now();
		}
	}, true);

	let blockKeyupSyncTimer = null;
	document.addEventListener("keyup", (e) => {
		if (editorMode !== "block" || !editorInstance) return;
		if (e.key !== "Enter" && e.key !== "Backspace" && e.key !== "Delete") return;
		const target = e.target;
		if (!target || (!target.closest?.("#editorjs") && !target.closest?.(".codex-editor"))) return;
		if (!window.KeepLocalCollabManager || !window.KeepLocalCollabManager.isActive()) return;

		isLocalUserEditing = true;
		lastLocalUserEditTime = Date.now();
		clearTimeout(blockKeyupSyncTimer);
		blockKeyupSyncTimer = setTimeout(async () => {
			if (isInitEditor || !editorInstance || editorMode !== "block") return;
			const editingId = editorLoadedFileId || selectedId;
			if (!editingId) return;
			const f = findNode(files, editingId);
			if (!f || f.type !== "file") return;
			try {
				const d = await saveEditorBlocks(editorInstance);
				const newMd = blocksToText(d);
				if (newMd !== f.content) {
					f.content = newMd;
					if (editorTextarea) editorTextarea.value = newMd;
					persistCurrent();
					syncWorkspace(false);
					window.KeepLocalCollabManager.handleLocalInput(newMd);
				}
			} catch (_) { }
		}, 90);
	}, true);

	editorTextarea.addEventListener("input", async () => {
		const targetId = (findNode(files, selectedId)?.type === "file") ? selectedId : editorLoadedFileId;
		const f = findNode(files, targetId);
		if (f?.type === "file") {
			isLocalUserEditing = true;
			lastLocalUserEditTime = Date.now();
			f.content = editorTextarea.value;
			persistCurrent();
			syncWorkspace(false);
			if (window.KeepLocalCollabManager && window.KeepLocalCollabManager.isActive()) {
				window.KeepLocalCollabManager.handleLocalInput(editorTextarea.value);
				isLocalUserEditing = false;
			}
		}
		updateLineNumbers();
		updateCodeHighlighting();
	});
	editorTextarea.addEventListener("keydown", (e) => {
		if (e.key === "Tab") {
			e.preventDefault();
			const val = editorTextarea.value;
			const start = editorTextarea.selectionStart;
			const end = editorTextarea.selectionEnd;

			if (e.shiftKey) {
				// Shift+Tab: Unindent (single or multi-line)
				const lineStart = val.lastIndexOf("\n", start - 1) + 1;
				let lineEnd = val.indexOf("\n", end);
				if (lineEnd === -1) lineEnd = val.length;

				const lines = val.substring(lineStart, lineEnd).split("\n");
				let firstLineRemoved = 0;
				let totalRemoved = 0;

				const unindented = lines.map((line, idx) => {
					let removeCount = 0;
					if (line.startsWith("    ")) {
						removeCount = 4;
					} else if (line.startsWith("\t")) {
						removeCount = 1;
					} else {
						const match = line.match(/^ {1,3}/);
						if (match) removeCount = match[0].length;
					}
					if (idx === 0) firstLineRemoved = removeCount;
					totalRemoved += removeCount;
					return line.slice(removeCount);
				});

				editorTextarea.value = val.substring(0, lineStart) + unindented.join("\n") + val.substring(lineEnd);
				editorTextarea.selectionStart = Math.max(lineStart, start - firstLineRemoved);
				editorTextarea.selectionEnd = Math.max(lineStart, end - totalRemoved);
				editorTextarea.dispatchEvent(new Event("input"));
			} else {
				// Tab: Indent
				if (start !== end && val.substring(start, end).includes("\n")) {
					// Multi-line selection: indent each line by prepending 4 spaces
					const lineStart = val.lastIndexOf("\n", start - 1) + 1;
					let lineEnd = val.indexOf("\n", end);
					if (lineEnd === -1) lineEnd = val.length;

					const lines = val.substring(lineStart, lineEnd).split("\n");
					const indented = lines.map(line => "    " + line);
					const addedTotal = 4 * lines.length;

					editorTextarea.value = val.substring(0, lineStart) + indented.join("\n") + val.substring(lineEnd);
					editorTextarea.selectionStart = start + 4;
					editorTextarea.selectionEnd = end + addedTotal;
					editorTextarea.dispatchEvent(new Event("input"));
				} else {
					// Single line / caret: insert 4 spaces
					editorTextarea.value = val.substring(0, start) + "    " + val.substring(end);
					editorTextarea.selectionStart = editorTextarea.selectionEnd = start + 4;
					editorTextarea.dispatchEvent(new Event("input"));
				}
			}
		}
		if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End" || e.key === "PageUp" || e.key === "PageDown") {
			requestAnimationFrame(updateCursor);
		}
	});
	editorTextarea.addEventListener("keyup", updateCursor);
	editorTextarea.addEventListener("click", updateCursor);
	editorTextarea.addEventListener("focus", updateCursor);

	document.addEventListener("selectionchange", () => {
		if (document.activeElement === editorTextarea) {
			updateCursor();
		}
	});

	plainWrapper?.addEventListener("click", (e) => {
		if (e.target !== editorTextarea && editorTextarea && !editorTextarea.disabled) {
			editorTextarea.focus();
			updateCursor();
		}
	});

	lineNumbersEl?.addEventListener("click", (e) => {
		if (!editorTextarea || editorTextarea.disabled) return;
		editorTextarea.focus();
		const computed = getComputedStyle(editorTextarea);
		const lineHeight = parseFloat(computed.lineHeight) || 20;
		const clickY = e.offsetY + (lineNumbersEl.scrollTop || 0);
		const targetLineIdx = Math.max(0, Math.floor((clickY - 12) / lineHeight));
		const lines = editorTextarea.value.split("\n");
		let pos = 0;
		for (let i = 0; i < Math.min(targetLineIdx, lines.length); i++) {
			pos += lines[i].length + 1;
		}
		editorTextarea.setSelectionRange(pos, pos);
		updateCursor();
	});

	editorTextarea.addEventListener("paste", async (e) => {
		const items = e.clipboardData?.items;
		if (!items) return;
		for (let i = 0; i < items.length; i++) {
			if (items[i].type && items[i].type.startsWith("image/")) {
				const file = items[i].getAsFile();
				if (file) {
					e.preventDefault();
					const relPath = await saveImageToAttachments(file);
					const mdLink = `![image](${relPath})\n`;
					const start = editorTextarea.selectionStart;
					const end = editorTextarea.selectionEnd;
					const val = editorTextarea.value;
					editorTextarea.value = val.substring(0, start) + mdLink + val.substring(end);
					editorTextarea.selectionStart = editorTextarea.selectionEnd = start + mdLink.length;
					editorTextarea.dispatchEvent(new Event("input"));
					return;
				}
			}
		}
	});

	editorTextarea.addEventListener("dragover", (e) => {
		if (e.dataTransfer?.types?.includes("Files")) {
			e.preventDefault();
		}
	});

	editorTextarea.addEventListener("drop", async (e) => {
		const transferFiles = e.dataTransfer?.files;
		if (transferFiles && transferFiles.length > 0) {
			for (let i = 0; i < transferFiles.length; i++) {
				if (transferFiles[i].type && transferFiles[i].type.startsWith("image/")) {
					e.preventDefault();
					const relPath = await saveImageToAttachments(transferFiles[i]);
					const mdLink = `![${transferFiles[i].name || "image"}](${relPath})\n`;
					const start = editorTextarea.selectionStart;
					const end = editorTextarea.selectionEnd;
					const val = editorTextarea.value;
					editorTextarea.value = val.substring(0, start) + mdLink + val.substring(end);
					editorTextarea.selectionStart = editorTextarea.selectionEnd = start + mdLink.length;
					editorTextarea.dispatchEvent(new Event("input"));
					return;
				}
			}
		}
	});

	// Ctrl/Cmd+Wheel → editor font size only
	document.querySelector(".main")?.addEventListener("wheel", (e) => {
		if (e.ctrlKey || e.metaKey) { e.preventDefault(); changeFontSize(e.deltaY < 0 ? 1 : -1); }
	}, { passive: false });

	// ============================================================
	// KEYBOARD SHORTCUTS
	// ============================================================
	document.addEventListener("keydown", async (e) => {
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
			e.preventDefault();
			if (!activeWsId) return;
			await autoSaveCurrentFile();
			persistCurrent();
			if (workspaceHandle) {
				if (!fsPermissionGranted) {
					await requestReauthorization();
				} else {
					await syncWorkspace(true);
					wsStatusBadge.textContent = "Saved ✓";
					setTimeout(() => {
						if (workspaceHandle && fsPermissionGranted) wsStatusBadge.textContent = workspaceHandle.name;
					}, 1500);
				}
			} else if (wsStatusBadge) {
				wsStatusBadge.textContent = "Saved locally ✓";
				setTimeout(() => {
					if (!workspaceHandle && wsStatusBadge) wsStatusBadge.textContent = "No folder";
				}, 1500);
			}
		}
		// New note shortcut: Alt+N (or Option+N) / Ctrl+N / Cmd+N
		if ((e.altKey || e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "n" || e.code === "KeyN") && !e.shiftKey && activeWsId) {
			e.preventDefault();
			addFile();
		}

		// Close note shortcut: Alt+W (or Option+W)
		if (e.altKey && (e.key.toLowerCase() === "w" || e.code === "KeyW") && activeWsId) {
			e.preventDefault();
			const targetId = (selectedId && findNode(files, selectedId)?.type === "file")
				? selectedId
				: (openTabs.length > 0 ? openTabs[openTabs.length - 1] : null);
			if (targetId) {
				closeTab(targetId);
			}
		}
	});

	document.addEventListener("keydown", (e) => {
		if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
			e.preventDefault();
			toggleTheme();
		}
	});

	// Helper to check if element is an input, textarea, or contenteditable editor
	function isEditableTarget(el) {
		if (!el) return false;
		const tag = el.tagName;
		return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable || (el.closest && !!el.closest('[contenteditable="true"]'));
	}

	// Help shortcuts: '?' toggles help when not typing in editor, F1 or Alt+H toggles anytime
	document.addEventListener("keydown", (e) => {
		// F1 or Alt+H (or Option+H) toggles help from anywhere
		if (e.key === "F1" || (e.altKey && (e.key.toLowerCase() === "h" || e.code === "KeyH"))) {
			e.preventDefault();
			toggleHelpModal();
			return;
		}

		// Ctrl/Cmd + Shift + ? (or Ctrl/Cmd + ?) toggles help
		if ((e.ctrlKey || e.metaKey) && (e.key === "?" || (e.shiftKey && (e.key === "/" || e.code === "Slash")))) {
			e.preventDefault();
			toggleHelpModal();
			return;
		}

		// '?' shortcut toggles help when not typing in an editable field
		if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) {
			if (helpModalOverlay?.classList.contains("active")) {
				e.preventDefault();
				hideHelpModal();
				return;
			}
			// Do not open if another prompt modal is open
			if (modalOverlay?.classList.contains("active")) return;

			if (!isEditableTarget(document.activeElement) && !isEditableTarget(e.target)) {
				e.preventDefault();
				toggleHelpModal();
			}
		}
	});

	// ============================================================
	// SIDEBAR RESIZE
	// ============================================================
	const resizeHandle = document.getElementById("resizeHandle");
	const sidebar = document.querySelector(".sidebar");
	let isResizing = false, startX = 0, startWidth = 0;

	resizeHandle?.addEventListener("mousedown", (e) => {
		isResizing = true; startX = e.clientX; startWidth = sidebar.offsetWidth;
		resizeHandle.classList.add("active"); sidebar.classList.add("resizing");
		document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
		e.preventDefault();
	});
	document.addEventListener("mousemove", (e) => {
		if (!isResizing) return;
		const newWidth = Math.max(180, Math.min(600, startWidth + (e.clientX - startX)));
		document.documentElement.style.setProperty("--sidebar-width", newWidth + "px");
		sidebar.style.width = "";
	});
	document.addEventListener("mouseup", () => {
		if (!isResizing) return;
		isResizing = false;
		resizeHandle?.classList.remove("active"); sidebar?.classList.remove("resizing");
		document.body.style.cursor = "auto"; document.body.style.userSelect = "auto";
		if (activeWsId) saveWsConfig(activeWsId);
	});

	// ============================================================
	// MOBILE SIDEBAR (A11Y-01)
	// ============================================================
	window.toggleMobileSidebar = function (force) {
		const sb = document.querySelector(".sidebar");
		const backdrop = document.getElementById("sidebarBackdrop");
		if (!sb) return;
		const isOpen = sb.classList.contains("mobile-open");
		const shouldOpen = typeof force === "boolean" ? force : !isOpen;
		if (shouldOpen) {
			sb.classList.add("mobile-open");
			if (backdrop) {
				backdrop.classList.remove("hidden");
				requestAnimationFrame(() => backdrop.classList.add("active"));
			}
		} else {
			sb.classList.remove("mobile-open");
			if (backdrop) {
				backdrop.classList.remove("active");
				setTimeout(() => {
					if (!sb.classList.contains("mobile-open")) {
						backdrop.classList.add("hidden");
					}
				}, 250);
			}
		}
	};

	window.closeMobileSidebar = function () {
		window.toggleMobileSidebar(false);
	};

	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			const sb = document.querySelector(".sidebar");
			if (sb?.classList.contains("mobile-open")) {
				window.closeMobileSidebar();
			}
		}
	});

	// ============================================================
	// FILE TREE DRAG DROP
	// ============================================================
	fileTreeEl.addEventListener("click", async (e) => {
		if (e.target === fileTreeEl) {
			selectedTreeId = null;
			explorerRootSelected = true;
			fileTreeEl.querySelectorAll(".file-item.folder-selected").forEach(x => x.classList.remove("folder-selected"));
			if (openTabs.length === 0 && selectedId) {
				await autoSaveCurrentFile();
				selectedId = null;
				render();
				persistCurrent();
				await loadFile();
			}
		}
	});
	fileTreeEl.ondragover = (e) => e.preventDefault();
	fileTreeEl.ondrop = async (e) => {
		e.preventDefault();
		if (e.dataTransfer?.files?.length) {
			await importUploadedFiles(e.dataTransfer.files);
			return;
		}
		if (draggedId) moveNode(draggedId, null);
	};

	// ============================================================
	// BEFOREUNLOAD FLUSH
	// ============================================================
	window.addEventListener("beforeunload", (e) => {
		if (editorSaveTimer !== null) {
			e.preventDefault();
			e.returnValue = "";
		}
		const targetId = (findNode(files, selectedId)?.type === "file") ? selectedId : editorLoadedFileId;
		if (targetId && editorTextarea) {
			const f = findNode(files, targetId);
			if (f?.type === "file" && !isImageFile(f.name) && !isBinaryDocumentFile(f.name) && !f.isBinary) {
				const isMarkdown = isMarkdownFile(f.name);
				if (editorMode === "plain" || !isMarkdown) {
					f.content = editorTextarea.value;
					persistCurrent();
				}
			}
		}
	});

	// ============================================================
	// INIT
	// ============================================================
	await KeepLocalDB.migrateFromLocalStorage();
	await loadWorkspaceMeta();

	// Apply last saved theme
	const globalTheme = localStorage.getItem("keeplocal_global_theme") || "dark";
	theme = globalTheme;
	applyConfig();

	// Parse initial route (supports #/workspaces, ?view=workspaces, ?safe=1, /workspaces, #/workspace/:id)
	function getInitialRoute() {
		const hash = (window.location.hash || "").replace(/^#\/?/, "").toLowerCase();
		const search = new URLSearchParams(window.location.search);
		const viewParam = (search.get("view") || "").toLowerCase();
		const isSafe = search.has("safe") || search.has("recovery");
		const path = window.location.pathname.toLowerCase();

		if (isSafe || viewParam === "workspaces" || hash === "workspaces" || path.endsWith("/workspaces")) {
			return { view: "workspaces" };
		}
		if (hash.startsWith("collab/")) {
			return { view: "collab" };
		}
		if (hash.startsWith("workspace/")) {
			const wsId = window.location.hash.replace(/^#\/?workspace\//i, "").trim();
			return { view: "editor", wsId };
		}
		return null;
	}

	const initialRoute = getInitialRoute();

	if (initialRoute?.view === "collab") {
		// Live collaboration direct link: ensure active workspace is ready for collaborative editing
		if (workspaces && workspaces.length > 0) {
			const lastActiveWsId = localStorage.getItem("keeplocal_active_ws_id");
			const targetWs = workspaces.find(w => w.id === lastActiveWsId) || workspaces[0];
			await openWorkspace(targetWs.id);
		} else {
			const ws = {
				id: uid("ws"),
				name: "My Notes",
				createdAt: Date.now(),
				lastOpenedAt: Date.now(),
				folderName: null,
				fileCount: 0
			};
			workspaces.push(ws);
			saveWorkspaceMeta();
			await openWorkspace(ws.id);
		}
	} else if (initialRoute?.view === "workspaces") {
		try { localStorage.removeItem("keeplocal_active_ws_id"); } catch (_) { }
		showWelcome();
	} else if (initialRoute?.view === "editor" && initialRoute.wsId) {
		const targetWs = workspaces.find(w => w.id === initialRoute.wsId);
		if (targetWs) {
			await openWorkspace(targetWs.id);
		} else {
			showWelcome();
		}
	} else {
		// Check for last active workspace or show welcome screen
		const lastActiveWsId = localStorage.getItem("keeplocal_active_ws_id");
		const targetWs = workspaces.find(w => w.id === lastActiveWsId);

		if (targetWs) {
			await openWorkspace(targetWs.id);
		} else {
			showWelcome();
		}
	}

	// Listen for route changes (e.g. Back/Forward browser navigation)
	window.addEventListener("hashchange", () => {
		const currentHash = (window.location.hash || "").replace(/^#\/?/, "").toLowerCase();
		if (currentHash === "workspaces" && activeWsId) {
			goHome();
		} else if (currentHash.startsWith("workspace/")) {
			const wsId = window.location.hash.replace(/^#\/?workspace\//i, "").trim();
			if (wsId && wsId !== activeWsId) {
				openWorkspace(wsId);
			}
		} else if (currentHash.startsWith("collab/")) {
			if (window.KeepLocalCollabManager) {
				window.KeepLocalCollabManager.checkUrlForSession();
			}
		}
	});

	async function refreshBrokenEditorImages(matchName = "", matchRelPath = "") {
		if (!editorInstance || editorMode !== "block") return;
		const activeF = selectedId ? findNode(files, selectedId) : findNode(files, editorLoadedFileId);
		if (!activeF || activeF.type !== "file" || isImageFile(activeF.name) || isActiveDocumentView(activeF)) return;

		const holder = document.getElementById("editorjs");
		if (!holder) return;
		const candidates = Array.from(holder.querySelectorAll(".ce-image-error-box, .ce-block [data-orig-url]"));
		if (!candidates.length) return;

		let shouldRerender = false;
		const matchLower = (matchName || "").toLowerCase();
		const relLower = (matchRelPath || "").toLowerCase();

		for (const el of candidates) {
			const blockWrap = el.classList.contains("ce-image-error-box")
				? (el.closest("[data-orig-url]") || el.closest(".ce-block"))
				: el;
			const origUrl = blockWrap?.dataset?.origUrl || el.querySelector?.("code")?.textContent?.trim() || "";
			if (!origUrl) continue;

			const imgEl = blockWrap?.querySelector?.("img");
			const hasWorkingImg = !!(imgEl && imgEl.getAttribute("src") && !blockWrap.querySelector(".ce-image-error-box") && imgEl.complete && imgEl.naturalWidth > 0);
			if (hasWorkingImg) continue;

			const resolved = resolveAttachmentUrl(origUrl);
			if (resolved) {
				shouldRerender = true;
				break;
			}
			const leaf = (origUrl.split(/[\\/]/).pop() || "").split("?")[0].split("#")[0].toLowerCase();
			if ((matchLower && leaf === matchLower) || (relLower && origUrl.toLowerCase().includes(relLower))) {
				if (resolveAttachmentUrl(`attachments/${matchName}`)) {
					shouldRerender = true;
					break;
				}
			}
		}

		if (!shouldRerender) return;
		return runEditorRender(async () => {
			if (!editorInstance || editorMode !== "block") return;
			const curHolder = document.getElementById("editorjs");
			if (!curHolder || !curHolder.querySelector(".ce-image-error-box")) return;
			const collabMgr = window.KeepLocalCollabManager;
			const wasApplying = collabMgr ? collabMgr.isApplyingRemote : false;
			if (collabMgr) collabMgr.isApplyingRemote = true;
			try {
				await editorInstance.isReady;
				const latestFile = selectedId ? findNode(files, selectedId) : findNode(files, editorLoadedFileId);
				const newBlocks = KeepLocalMarkdown.textToBlocks(latestFile?.content || "");
				await editorInstance.render({ blocks: newBlocks });
				applyBlockTightFlags(newBlocks);
			} catch (err) {
				console.warn("[KeepLocal] Error refreshing healed editor images:", err);
			} finally {
				if (collabMgr) {
					setTimeout(() => { collabMgr.isApplyingRemote = wasApplying; }, 250);
				}
			}
		});
	}

	// ============================================================
	// KEEPLOCAL PUBLIC API (Collaboration & Extensibility Hook)
	// ============================================================
	window.KeepLocalAPI = {
		getActiveFile: () => (selectedId ? findNode(files, selectedId) : null),
		getActiveFileId: () => selectedId,
		getFiles: () => files,
		getEditorMode: () => (isEffectivePlainMode() ? "plain" : "block"),
		getEditorInstance: () => editorInstance,
		runEditorRender: (fn) => runEditorRender(fn),
		getEditorTextarea: () => editorTextarea,
		findNode: (id) => findNode(files, id),
		persistCurrent: () => persistCurrent(),
		syncWorkspace: (immediate = false) => syncWorkspace(immediate),
		loadFile: () => loadFile(),
		exitCsvPreview: async () => {
			csvPreviewFileId = null;
			window.KeepLocalViewer?.clearViewer?.();
			updateEditorModeUI();
			await loadFile();
		},
		updateLineNumbers: () => updateLineNumbers(),
		updateCodeHighlighting: () => updateCodeHighlighting(),
		ensureActiveWorkspace: async () => {
			if (activeWsId && !welcomeScreen.classList.contains("hidden")) {
				welcomeScreen.classList.add("hidden");
				appShell.classList.remove("hidden");
				return activeWsId;
			}
			if (activeWsId) {
				welcomeScreen.classList.add("hidden");
				appShell.classList.remove("hidden");
				return activeWsId;
			}
			if (workspaces && workspaces.length > 0) {
				await openWorkspace(workspaces[0].id);
				welcomeScreen.classList.add("hidden");
				appShell.classList.remove("hidden");
				return activeWsId;
			}
			const ws = {
				id: uid("ws"),
				name: "My Notes",
				createdAt: Date.now(),
				lastOpenedAt: Date.now(),
				folderName: null,
				fileCount: 0
			};
			workspaces.push(ws);
			saveWorkspaceMeta();
			await openWorkspace(ws.id);
			welcomeScreen.classList.add("hidden");
			appShell.classList.remove("hidden");
			return activeWsId;
		},
		openFileById: async (id) => {
			if (!activeWsId || !welcomeScreen.classList.contains("hidden")) {
				if (workspaces && workspaces.length > 0) {
					await openWorkspace(workspaces[0].id);
				}
			}
			welcomeScreen.classList.add("hidden");
			appShell.classList.remove("hidden");
			selectedId = id;
			if (!openTabs.includes(id)) {
				openTabs.push(id);
			}
			persistCurrent();
			render();
			await loadFile();
			syncWorkspace();
		},
		addFileWithContent: async (name, content = "") => {
			if (!activeWsId || !welcomeScreen.classList.contains("hidden")) {
				if (workspaces && workspaces.length > 0) {
					await openWorkspace(workspaces[0].id);
				} else {
					const ws = {
						id: uid("ws"),
						name: "My Notes",
						createdAt: Date.now(),
						lastOpenedAt: Date.now(),
						folderName: null,
						fileCount: 0
					};
					workspaces.push(ws);
					saveWorkspaceMeta();
					await openWorkspace(ws.id);
				}
			}
			welcomeScreen.classList.add("hidden");
			appShell.classList.remove("hidden");

			let finalName = (name || "untitled.md").trim() || "untitled.md";
			if (!finalName.includes(".")) finalName += ".md";
			let c = 1;
			while (nameExistsInArray(files, finalName)) {
				finalName = finalName.replace(/\.md$/i, "") + `-${c++}.md`;
			}
			const nf = { id: uid("file"), name: finalName, type: "file", content: content || "" };
			files.push(nf);
			if (!openTabs.includes(nf.id)) {
				openTabs.push(nf.id);
			}
			selectedId = nf.id;
			persistCurrent();
			render();
			await loadFile();
			syncWorkspace();
			return nf;
		},
		createWorkspaceNamed: async (name = "Shared Workspace") => {
			const base = (name || "Shared Workspace").trim() || "Shared Workspace";
			const uniqueName = wsNameExists(base) ? uniqueWsName(base) : base;
			const ws = {
				id: uid("ws"),
				name: uniqueName,
				createdAt: Date.now(),
				lastOpenedAt: Date.now(),
				folderName: null,
				fileCount: 0
			};
			workspaces.push(ws);
			saveWorkspaceMeta();
			await openWorkspace(ws.id);
			return ws;
		},
		isWelcomeVisible: () => !!(welcomeScreen && !welcomeScreen.classList.contains("hidden")),
		getWorkspaces: () => workspaces,
		getActiveWorkspace: () => workspaces.find(w => w.id === activeWsId) || null,
		openWorkspace: async (id) => openWorkspace(id),
		renderWorkspaceCards: () => renderWorkspaceCards(),
		ensureCollabWorkspace: async (wsName, parkId, extraMeta = {}) => {
			let target = workspaces.find(w => w.isCollab && w.collabParkId === parkId);
			const now = Date.now();
			const cleanDisplayId = extraMeta.displayParkId || String(parkId).replace(/^note_/, "");
			if (!target) {
				const cleanName = (wsName || "").trim() || "Shared Workspace";
				target = {
					id: uid("ws"),
					name: cleanName,
					createdAt: now,
					lastOpenedAt: now,
					folderName: null,
					fileCount: 0,
					isCollab: true,
					collabParkId: parkId,
					collabDisplayParkId: cleanDisplayId,
					sharedBy: extraMeta.hostName || "",
					collabScope: extraMeta.scope || "workspace",
					collabStrategy: extraMeta.strategy || "",
					collabStartedAt: extraMeta.startedAt || null,
					collabJoinedAt: now,
					collabLastActiveAt: now,
					collabMembers: mergeCollabMembersList([], extraMeta.members || [])
				};
				workspaces.push(target);
				saveWorkspaceMeta();
				renderWorkspaceCards();
			} else {
				let changed = false;
				if (wsName && target.name !== wsName) { target.name = wsName; changed = true; }
				if (extraMeta.hostName && target.sharedBy !== extraMeta.hostName) { target.sharedBy = extraMeta.hostName; changed = true; }
				if (cleanDisplayId && target.collabDisplayParkId !== cleanDisplayId) { target.collabDisplayParkId = cleanDisplayId; changed = true; }
				if (extraMeta.scope && target.collabScope !== extraMeta.scope) { target.collabScope = extraMeta.scope; changed = true; }
				if (extraMeta.strategy && target.collabStrategy !== extraMeta.strategy) { target.collabStrategy = extraMeta.strategy; changed = true; }
				if (extraMeta.startedAt && !target.collabStartedAt) { target.collabStartedAt = extraMeta.startedAt; changed = true; }
				if (!target.collabJoinedAt) { target.collabJoinedAt = target.createdAt || now; changed = true; }
				target.collabLastActiveAt = now;
				if (Array.isArray(extraMeta.members) && extraMeta.members.length > 0) {
					target.collabMembers = mergeCollabMembersList(target.collabMembers || [], extraMeta.members);
					changed = true;
				}
				if (changed) saveWorkspaceMeta();
			}
			await openWorkspace(target.id);
			welcomeScreen.classList.add("hidden");
			appShell.classList.remove("hidden");
			refreshWorkspaceInfoIfOpen(target.id);
			return target;
		},
		reconcileCollabFile: async (tempFileId, realName, syncedContent = "", extraMeta = {}) => {
			if (!realName) return tempFileId || null;
			const targetWs = workspaces.find(w => w.id === activeWsId && w.isCollab);
			if (targetWs) {
				let changed = false;
				if (targetWs.name !== realName) { targetWs.name = realName; changed = true; }
				if (extraMeta.parkId && targetWs.collabParkId !== extraMeta.parkId) { targetWs.collabParkId = extraMeta.parkId; changed = true; }
				if (extraMeta.displayParkId && targetWs.collabDisplayParkId !== extraMeta.displayParkId) { targetWs.collabDisplayParkId = extraMeta.displayParkId; changed = true; }
				if (extraMeta.hostName && targetWs.sharedBy !== extraMeta.hostName) { targetWs.sharedBy = extraMeta.hostName; changed = true; }
				if (extraMeta.strategy && targetWs.collabStrategy !== extraMeta.strategy) { targetWs.collabStrategy = extraMeta.strategy; changed = true; }
				if (extraMeta.startedAt && !targetWs.collabStartedAt) { targetWs.collabStartedAt = extraMeta.startedAt; changed = true; }
				if (changed) { saveWorkspaceMeta(); renderWorkspaceCards(); refreshWorkspaceInfoIfOpen(targetWs.id); }
			}

			const existingReal = files.find(f => f.type === "file" && f.name === realName);
			const tempNode = tempFileId ? findNode(files, tempFileId) : files.find(f => f.type === "file" && f.name === "Shared_Note.md");
			let finalFile = null;

			if (existingReal) {
				existingReal.content = syncedContent;
				if (tempNode && tempNode.id !== existingReal.id && tempNode.name === "Shared_Note.md") {
					const idx = files.findIndex(f => f.id === tempNode.id);
					if (idx !== -1) files.splice(idx, 1);
					const tabIdx = openTabs.indexOf(tempNode.id);
					if (tabIdx !== -1) openTabs.splice(tabIdx, 1);
				}
				finalFile = existingReal;
			} else if (tempNode && tempNode.type === "file") {
				tempNode.name = realName;
				tempNode.content = syncedContent;
				finalFile = tempNode;
			} else if (window.KeepLocalAPI?.addFileWithContent) {
				finalFile = await window.KeepLocalAPI.addFileWithContent(realName, syncedContent);
			}

			if (finalFile) {
				selectedId = finalFile.id;
				if (!openTabs.includes(finalFile.id)) openTabs.push(finalFile.id);
				if (targetWs) {
					targetWs.fileCount = countAllFiles(files);
					saveWorkspaceMeta();
				}
				persistCurrent();
				render();
				await loadFile();
				updateBreadcrumbs();
			}
			return finalFile ? finalFile.id : null;
		},
		setFileTree: async (newFiles, options = {}) => {
			if (!Array.isArray(newFiles)) return;
			const prevActive = selectedId ? findNode(files, selectedId) : null;
			const prevContent = (prevActive && prevActive.type === "file" && !prevActive.isBinary) ? (prevActive.content || "") : null;
			files = newFiles;
			if (activeWsId) {
				const ws = workspaces.find(w => w.id === activeWsId);
				if (ws) {
					ws.fileCount = countAllFiles(files);
					saveWorkspaceMeta();
				}
				saveWsFiles(activeWsId);
			}
			if (selectedId && !findNode(files, selectedId)) {
				selectedId = null;
			}
			if (!selectedId && options.preferredFileId && findNode(files, options.preferredFileId)?.type === "file") {
				selectedId = options.preferredFileId;
			}
			if (!selectedId && options.autoSelectFirst) {
				const first = findFirstFile(files);
				if (first) selectedId = first.id;
			}
			if (selectedId && !openTabs.includes(selectedId)) {
				openTabs.push(selectedId);
			}
			render();
			if (options.reloadActiveFile && selectedId) {
				await loadFile();
			} else if (selectedId) {
				const nextActive = findNode(files, selectedId);
				if (nextActive && nextActive.type === "file" && !nextActive.isBinary && prevContent !== null && (nextActive.content || "") !== prevContent && !isLocalUserEditing) {
					await loadFile();
				} else {
					await refreshBrokenEditorImages();
				}
			}
		},
		receiveCollabAttachment: async ({ nodeId, name, mimeType, relPath, blob, hash }) => {
			if (!blob || (!name && !nodeId)) return null;
			const cleanName = (name || "image.webp").trim();
			let targetNode = nodeId ? findNode(files, nodeId) : null;
			const isAttFolderTarget = !relPath || /^attachments\//i.test(String(relPath).replace(/^\.?\//, "")) || window.KeepLocalCollabManager?.getScope?.() === "note";

			if (!targetNode && isAttFolderTarget) {
				const folder = getOrCreateAttachmentsFolder();
				targetNode = folder.children?.find(c => c.type === "file" && c.name.toLowerCase() === cleanName.toLowerCase()) || null;
				if (!targetNode) {
					targetNode = {
						id: nodeId || uid("file"),
						name: cleanName,
						type: "file",
						isBinary: true,
						mimeType: mimeType || getImageMimeType(cleanName),
						content: blob,
						size: blob.size,
						_hash: hash || null
					};
					folder.children = folder.children || [];
					folder.children.push(targetNode);
				}
			}

			if (targetNode && targetNode.type === "file") {
				targetNode.content = blob;
				targetNode.isBinary = true;
				if (mimeType) targetNode.mimeType = mimeType;
				targetNode.size = blob.size;
				if (hash) targetNode._hash = hash;

				if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
					try {
						const prevUrl = attachmentBlobUrlMap.get(targetNode.id);
						if (prevUrl && prevUrl.startsWith("blob:")) {
							try { URL.revokeObjectURL(prevUrl); } catch (_) { }
						}
						const blobUrl = URL.createObjectURL(blob);
						attachmentBlobUrlMap.set(targetNode.id, blobUrl);
						attachmentBlobUrlMap.set(`attachments/${targetNode.name}`, blobUrl);
						attachmentBlobUrlMap.set(`./attachments/${targetNode.name}`, blobUrl);
						attachmentBlobUrlMap.set(`/attachments/${targetNode.name}`, blobUrl);
						attachmentBlobUrlMap.set(targetNode.name, blobUrl);
						if (relPath) {
							attachmentBlobUrlMap.set(relPath, blobUrl);
						}
					} catch (_) { }
				}

				persistCurrent();
				render();
				if (workspaceHandle) syncWorkspace();
				if (selectedId === targetNode.id || editorLoadedFileId === targetNode.id) {
					await loadFile();
				} else {
					await refreshBrokenEditorImages(targetNode.name, relPath);
				}
				return targetNode;
			}
			return null;
		},
		refreshBrokenEditorImages: (matchName = "", matchRelPath = "") => refreshBrokenEditorImages(matchName, matchRelPath),
		collapseAllFolders: () => window.collapseAllFolders?.(),
		getEditorContainer: () => document.querySelector(".editor-container"),
		getCursorOverlay: () => document.getElementById("collabCursorOverlay"),
		applyBlockTightFlags: (blocks) => applyBlockTightFlags(blocks),
		refreshCollabPresenceUI: () => refreshCollabPresenceUI(),
		updateCollabHostName: (hostName) => {
			if (!activeWsId || !hostName) return;
			const ws = workspaces.find(w => w.id === activeWsId && w.isCollab);
			if (ws && ws.sharedBy !== hostName) {
				ws.sharedBy = hostName;
				saveWorkspaceMeta();
				renderWorkspaceCards();
				refreshWorkspaceInfoIfOpen(ws.id);
			}
		},
		updateCollabWorkspaceInfo: (info = {}) => {
			if (!info || typeof info !== "object") return;
			let target = null;
			if (info.isHost) {
				target = (info.workspaceId ? workspaces.find(w => w.id === info.workspaceId && !w.isCollab) : null)
					|| workspaces.find(w => w.id === activeWsId && !w.isCollab)
					|| workspaces.find(w => w.id === activeWsId);
			} else {
				target = (info.parkKey ? workspaces.find(w => w.isCollab && w.collabParkId === info.parkKey) : null)
					|| workspaces.find(w => w.id === activeWsId && w.isCollab);
			}
			if (!target) return;

			let changed = false;
			if (info.displayParkId && target.collabDisplayParkId && target.collabDisplayParkId !== info.displayParkId) {
				target.collabMembers = [];
				target.collabStartedAt = null;
				target.collabJoinedAt = null;
				changed = true;
			}
			if (info.hostName && target.sharedBy !== info.hostName) {
				target.sharedBy = info.hostName;
				changed = true;
			}
			if (info.displayParkId && target.collabDisplayParkId !== info.displayParkId) {
				target.collabDisplayParkId = info.displayParkId;
				changed = true;
			}
			if (info.parkKey && !target.isCollab && target.collabParkId !== info.parkKey) {
				target.collabParkId = info.parkKey;
				changed = true;
			}
			if (info.scope && target.collabScope !== info.scope) {
				target.collabScope = info.scope;
				changed = true;
			}
			if (info.strategy && target.collabStrategy !== info.strategy) {
				target.collabStrategy = info.strategy;
				changed = true;
			}
			if (info.startedAt && target.collabStartedAt !== info.startedAt) {
				target.collabStartedAt = info.startedAt;
				changed = true;
			}
			if (info.joinedAt && !target.collabJoinedAt) {
				target.collabJoinedAt = info.joinedAt;
				changed = true;
			}
			if (info.lastActiveAt && (!target.collabLastActiveAt || info.lastActiveAt > target.collabLastActiveAt)) {
				target.collabLastActiveAt = info.lastActiveAt;
				changed = true;
			}
			if (Array.isArray(info.members) && info.members.length > 0) {
				const merged = mergeCollabMembersList(target.collabMembers || [], info.members);
				const prevJson = JSON.stringify(target.collabMembers || []);
				const nextJson = JSON.stringify(merged);
				if (prevJson !== nextJson) {
					target.collabMembers = merged;
					changed = true;
				}
			}
			if (changed) {
				saveWorkspaceMeta();
				if (welcomeScreen && !welcomeScreen.classList.contains("hidden")) {
					renderWorkspaceCards();
				}
			}
			refreshWorkspaceInfoIfOpen(target.id);
		},
		refreshWorkspaceInfoIfOpen: (wsId = null) => refreshWorkspaceInfoIfOpen(wsId),
		isLocalEditing: () => isLocalUserEditing,
		setLocalEditing: (v) => { isLocalUserEditing = !!v; }
	};

	window.switchCollabScope = function (scope) {
		const cardNote = document.getElementById("collabScopeCardNote");
		const cardWs = document.getElementById("collabScopeCardWorkspace");
		const radioNote = document.getElementById("collabScopeNote");
		const radioWs = document.getElementById("collabScopeWorkspace");

		if (scope === "workspace") {
			if (cardNote) cardNote.classList.remove("active");
			if (cardWs) cardWs.classList.add("active");
			if (radioWs) radioWs.checked = true;
		} else {
			if (cardNote) cardNote.classList.add("active");
			if (cardWs) cardWs.classList.remove("active");
			if (radioNote) radioNote.checked = true;
		}
		if (window.KeepLocalCollabManager) {
			window.KeepLocalCollabManager.setScope(scope);
		}
	};

	// First time visit: show product onboarding & help modal
	const hasSeenHelp = localStorage.getItem("keeplocal_help_seen");
	if (!hasSeenHelp) {
		localStorage.setItem("keeplocal_help_seen", "true");
		setTimeout(() => {
			openHelpModal();
		}, 200);
	}
});

// ============================================================
// SERVICE WORKER REGISTRATION (ARCH-01)
// ============================================================
if ("serviceWorker" in navigator && (window.location.protocol === "http:" || window.location.protocol === "https:")) {
	window.addEventListener("load", () => {
		navigator.serviceWorker.register("./sw.js").catch((err) => {
			console.warn("[KeepLocal] Service Worker registration failed:", err);
		});
	});
}

