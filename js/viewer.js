/* ============================================================
   KEEPLOCAL — viewer.js
   100% Local-First Document & Media Viewer
   Supports PDF, Word (.doc/.docx/.odt/.rtf), Excel (.xls/.xlsx/.ods/.csv/.tsv),
   PowerPoint (.ppt/.pptx/.odp), Audio, and Video with offline JSZip fallbacks.
   ============================================================ */

(function (global) {
	"use strict";

	const CDN_SCRIPTS = {
		mammoth: "https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js",
		xlsx: "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"
	};

	const loadedScriptPromises = new Map();
	const activeObjectUrls = new Set();
	let activeRenderToken = 0;

	function escHtml(s) {
		if (s === null || s === undefined) return "";
		return String(s)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	function formatBytes(bytes) {
		if (!bytes || bytes <= 0) return "";
		const k = 1024;
		const sizes = ["B", "KB", "MB", "GB"];
		const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
		return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
	}

	function trackObjectUrl(url) {
		if (url && url.startsWith("blob:")) {
			activeObjectUrls.add(url);
		}
		return url;
	}

	function revokeActiveUrls() {
		for (const url of activeObjectUrls) {
			try {
				if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
					URL.revokeObjectURL(url);
				}
			} catch (_) { }
		}
		activeObjectUrls.clear();
	}

	function loadExternalScript(url, timeoutMs = 8000) {
		if (typeof document === "undefined") return Promise.reject(new Error("No DOM"));
		if (loadedScriptPromises.has(url)) return loadedScriptPromises.get(url);

		const p = new Promise((resolve, reject) => {
			const existing = Array.from(document.scripts || []).find(s => s.src === url);
			if (existing && existing.dataset.loaded === "1") {
				resolve();
				return;
			}
			const script = document.createElement("script");
			script.src = url;
			script.async = true;
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					reject(new Error(`Timeout loading ${url}`));
				}
			}, timeoutMs);

			script.onload = () => {
				clearTimeout(timer);
				script.dataset.loaded = "1";
				if (!settled) {
					settled = true;
					resolve();
				}
			};
			script.onerror = () => {
				clearTimeout(timer);
				loadedScriptPromises.delete(url);
				if (!settled) {
					settled = true;
					reject(new Error(`Failed to load ${url}`));
				}
			};
			document.head.appendChild(script);
		});

		loadedScriptPromises.set(url, p);
		return p;
	}

	function sanitizeRichHtml(html) {
		if (!html || typeof document === "undefined") return "";
		const tpl = document.createElement("template");
		tpl.innerHTML = html;
		const forbidden = tpl.content.querySelectorAll("script, iframe, object, embed, link[rel='import'], meta, base");
		forbidden.forEach(el => el.remove());

		tpl.content.querySelectorAll("*").forEach(el => {
			for (const attr of Array.from(el.attributes)) {
				const name = attr.name.toLowerCase();
				const val = (attr.value || "").trim();
				if (name.startsWith("on")) {
					el.removeAttribute(attr.name);
				} else if (name === "href" || name === "src") {
					if (/^\s*(javascript|vbscript):/i.test(val) || (/^\s*data:/i.test(val) && !/^\s*data:image\//i.test(val))) {
						el.setAttribute(attr.name, "#");
					}
				}
			}
		});
		return tpl.innerHTML;
	}

	async function toArrayBuffer(file) {
		const content = file?.content;
		if (!content) return new ArrayBuffer(0);
		if (content instanceof ArrayBuffer) return content;
		if (ArrayBuffer.isView(content)) {
			return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}
		if (typeof Blob !== "undefined" && content instanceof Blob) {
			return await content.arrayBuffer();
		}
		if (typeof content === "string") {
			if (content.startsWith("data:") && content.includes(";base64,")) {
				const b64 = content.split(";base64,")[1] || "";
				const bin = atob(b64);
				const out = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
				return out.buffer;
			}
			if (typeof TextEncoder !== "undefined") {
				return new TextEncoder().encode(content).buffer;
			}
		}
		return new ArrayBuffer(0);
	}

	async function toBlob(file, mimeType) {
		const content = file?.content;
		const type = mimeType || file?.mimeType || "application/octet-stream";
		if (typeof Blob !== "undefined" && content instanceof Blob) {
			return content.type === type ? content : new Blob([content], { type });
		}
		const buf = await toArrayBuffer(file);
		return new Blob([buf], { type });
	}

	// ============================================================
	// BUILT-IN PARSERS (PURE JS, WORKS OFFLINE & IN NODE TESTS)
	// ============================================================

	function parseCsvTable(text, delimiter = ",") {
		if (!text || typeof text !== "string") return [];
		const rows = [];
		let row = [];
		let field = "";
		let inQuotes = false;

		for (let i = 0; i < text.length; i++) {
			const ch = text[i];
			const next = text[i + 1];

			if (inQuotes) {
				if (ch === '"' && next === '"') {
					field += '"';
					i++;
				} else if (ch === '"') {
					inQuotes = false;
				} else {
					field += ch;
				}
			} else {
				if (ch === '"') {
					inQuotes = true;
				} else if (ch === delimiter) {
					row.push(field);
					field = "";
				} else if (ch === "\r" && next === "\n") {
					row.push(field);
					rows.push(row);
					row = [];
					field = "";
					i++;
				} else if (ch === "\n" || ch === "\r") {
					row.push(field);
					rows.push(row);
					row = [];
					field = "";
				} else {
					field += ch;
				}
			}
		}
		if (field.length > 0 || row.length > 0) {
			row.push(field);
			rows.push(row);
		}
		return rows;
	}

	function stripRtf(rtfText) {
		if (!rtfText || typeof rtfText !== "string") return "";
		const skipGroups = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer", "*"]);
		const stack = [{ skip: false }];
		const out = [];
		let i = 0;

		while (i < rtfText.length) {
			const ch = rtfText[i];
			const cur = stack[stack.length - 1];
			if (ch === "{") {
				const lookahead = rtfText.slice(i + 1, i + 24);
				const m = lookahead.match(/^\\(\*|[a-zA-Z]+)/);
				const shouldSkip = cur.skip || (m && skipGroups.has(m[1]));
				stack.push({ skip: !!shouldSkip });
				i++;
			} else if (ch === "}") {
				if (stack.length > 1) stack.pop();
				i++;
			} else if (ch === "\\") {
				const next = rtfText[i + 1];
				if (next === "\\" || next === "{" || next === "}") {
					if (!cur.skip) out.push(next);
					i += 2;
				} else if (next === "'") {
					const hex = rtfText.slice(i + 2, i + 4);
					if (/^[0-9a-fA-F]{2}$/.test(hex)) {
						if (!cur.skip) out.push(String.fromCharCode(parseInt(hex, 16)));
						i += 4;
					} else {
						i += 2;
					}
				} else {
					const m = rtfText.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)?[ ]?/);
					if (m) {
						const word = m[1];
						const param = m[2] !== undefined ? parseInt(m[2], 10) : null;
						i += 1 + m[0].length;
						if (skipGroups.has(word)) {
							cur.skip = true;
						} else if (!cur.skip) {
							if (word === "par" || word === "line") out.push("\n");
							else if (word === "tab") out.push("\t");
							else if (word === "u" && param !== null) {
								const code = param < 0 ? 65536 + param : param;
								out.push(String.fromCharCode(code));
								if (rtfText[i] === "?") i++;
							}
						}
					} else {
						i += 2;
					}
				}
			} else if (ch === "\r" || ch === "\n") {
				i++;
			} else {
				if (!cur.skip) out.push(ch);
				i++;
			}
		}

		return out.join("").replace(/\n{3,}/g, "\n\n").trim();
	}

	function extractLegacyOfficeText(bytesInput) {
		const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput || 0);
		if (!bytes.length) return "";

		const isReadableCode = (code) =>
			(code >= 0x20 && code <= 0x7e) ||
			code === 0x09 || code === 0x0a || code === 0x0d ||
			(code >= 0xa0 && code <= 0x024f);

		const noiseRe = /^(?:Root Entry|WordDocument|1Table|0Table|Data|SummaryInformation|DocumentSummaryInformation|CompObj|ObjectPool|Current User|PowerPoint Document|Pictures|Times New Roman|Calibri|Cambria|Arial|Tahoma|Verdana|Symbol|Wingdings|Normal(?:\.dotm)?|Default Paragraph Font|Heading \d|Microsoft (?:Word|PowerPoint|Excel)|[A-F0-9]{16,})$/i;

		const chunks = [];
		// Pass 1: UTF-16LE sequences (used heavily by OLE2 Word .doc and PowerPoint .ppt, even or odd aligned)
		for (let offset = 0; offset < 2; offset++) {
			let utf16 = "";
			for (let i = offset; i + 1 < bytes.length; i += 2) {
				const code = bytes[i] | (bytes[i + 1] << 8);
				if (isReadableCode(code)) {
					utf16 += code === 0x0d ? "\n" : String.fromCharCode(code);
				} else {
					const trimmed = utf16.trim();
					if (trimmed.length >= 5 && /[a-zA-Z0-9]{3,}/.test(trimmed)) chunks.push(trimmed);
					utf16 = "";
				}
			}
			const trimmed = utf16.trim();
			if (trimmed.length >= 5 && /[a-zA-Z0-9]{3,}/.test(trimmed)) chunks.push(trimmed);
		}

		// Pass 2: ASCII/Latin sequences (also common in legacy .doc / .ppt text streams)
		let ascii = "";
		let asciiRun = "";
		for (let i = 0; i < bytes.length; i++) {
			const b = bytes[i];
			if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
				asciiRun += b === 0x0d ? "\n" : String.fromCharCode(b);
			} else {
				if (asciiRun.trim().length >= 8 && /[a-zA-Z0-9]{3,}/.test(asciiRun)) {
					ascii += asciiRun.trim() + "\n";
				}
				asciiRun = "";
			}
		}
		if (asciiRun.trim().length >= 8 && /[a-zA-Z0-9]{3,}/.test(asciiRun)) {
			ascii += asciiRun.trim();
		}

		const seen = new Set();
		const cleaned = [];
		const candidates = [...chunks, ...ascii.split(/\n+/)]
			.map(s => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ").replace(/[ ]{2,}/g, " ").trim())
			.filter(s => s.length >= 4 && /[a-zA-Z0-9]/.test(s) && !noiseRe.test(s));

		for (const line of candidates) {
			if (!seen.has(line)) {
				seen.add(line);
				cleaned.push(line);
			}
		}
		return cleaned.join("\n\n");
	}

	function colLettersToIndex(letters) {
		let col = 0;
		for (let i = 0; i < letters.length; i++) {
			col = col * 26 + (letters.charCodeAt(i) - 64);
		}
		return Math.max(0, col - 1);
	}

	function parseXml(xmlText) {
		if (!xmlText || typeof DOMParser === "undefined") return null;
		try {
			const parser = new DOMParser();
			return parser.parseFromString(xmlText, "application/xml");
		} catch (_) {
			return null;
		}
	}

	function getElementsByLocalName(root, localName) {
		if (!root) return [];
		if (typeof root.getElementsByTagNameNS === "function") {
			return Array.from(root.getElementsByTagNameNS("*", localName));
		}
		return Array.from(root.getElementsByTagName(localName) || []);
	}

	function getChildByLocalName(parent, localName) {
		if (!parent || !parent.childNodes) return null;
		for (let i = 0; i < parent.childNodes.length; i++) {
			const ch = parent.childNodes[i];
			if (ch.nodeType === 1 && (ch.localName === localName || ch.nodeName?.split(":").pop() === localName)) {
				return ch;
			}
		}
		return null;
	}

	function getChildrenByLocalName(parent, localName) {
		const out = [];
		if (!parent || !parent.childNodes) return out;
		for (let i = 0; i < parent.childNodes.length; i++) {
			const ch = parent.childNodes[i];
			if (ch.nodeType === 1 && (ch.localName === localName || ch.nodeName?.split(":").pop() === localName)) {
				out.push(ch);
			}
		}
		return out;
	}

	function extractXmlTextRuns(node) {
		if (!node) return "";
		let out = "";
		const walk = (el) => {
			if (!el) return;
			if (el.nodeType === 3) return;
			const ln = el.localName || el.nodeName?.split(":").pop() || "";
			if (ln === "t") {
				out += el.textContent || "";
				return;
			}
			if (ln === "tab") {
				out += "\t";
				return;
			}
			if (ln === "br" || ln === "cr") {
				out += "\n";
				return;
			}
			for (let i = 0; i < (el.childNodes?.length || 0); i++) {
				walk(el.childNodes[i]);
			}
		};
		walk(node);
		return out;
	}

	async function parseDocxWithJSZip(arrayBuffer, JSZipLib) {
		const zip = await JSZipLib.loadAsync(arrayBuffer);
		const docEntry = zip.file("word/document.xml");
		if (!docEntry) throw new Error("Missing word/document.xml");
		const xml = await docEntry.async("string");
		const doc = parseXml(xml);
		if (!doc) throw new Error("Unable to parse DOCX XML");

		const body = getElementsByLocalName(doc, "body")[0] || doc.documentElement;
		const htmlParts = [];
		const textParts = [];

		for (const child of Array.from(body.childNodes || [])) {
			if (child.nodeType !== 1) continue;
			const ln = child.localName || child.nodeName?.split(":").pop();

			if (ln === "p") {
				const pPr = getChildByLocalName(child, "pPr");
				const pStyle = pPr ? getChildByLocalName(pPr, "pStyle") : null;
				const styleVal = pStyle?.getAttribute("w:val") || pStyle?.getAttribute("val") || "";
				const isList = !!(pPr && getChildByLocalName(pPr, "numPr"));

				const runParts = [];
				let plainLine = "";
				for (const pChild of Array.from(child.childNodes || [])) {
					if (pChild.nodeType !== 1) continue;
					const pln = pChild.localName || pChild.nodeName?.split(":").pop();
					if (pln === "r") {
						const rPr = getChildByLocalName(pChild, "rPr");
						const isBold = !!(rPr && getChildByLocalName(rPr, "b"));
						const isItalic = !!(rPr && getChildByLocalName(rPr, "i"));
						const txt = extractXmlTextRuns(pChild);
						if (!txt) continue;
						plainLine += txt;
						let formatted = escHtml(txt).replace(/\n/g, "<br>");
						if (isBold) formatted = `<strong>${formatted}</strong>`;
						if (isItalic) formatted = `<em>${formatted}</em>`;
						runParts.push(formatted);
					} else if (pln === "hyperlink") {
						const txt = extractXmlTextRuns(pChild);
						plainLine += txt;
						runParts.push(`<u>${escHtml(txt)}</u>`);
					}
				}

				const htmlInner = runParts.join("") || "&nbsp;";
				const headingMatch = styleVal.match(/Heading([1-6])/i);
				if (headingMatch) {
					const lvl = headingMatch[1];
					htmlParts.push(`<h${lvl}>${htmlInner}</h${lvl}>`);
					textParts.push(`${"#".repeat(Number(lvl))} ${plainLine}`);
				} else if (/^Title$/i.test(styleVal)) {
					htmlParts.push(`<h1>${htmlInner}</h1>`);
					textParts.push(`# ${plainLine}`);
				} else if (isList) {
					htmlParts.push(`<ul><li>${htmlInner}</li></ul>`);
					textParts.push(`- ${plainLine}`);
				} else {
					htmlParts.push(`<p>${htmlInner}</p>`);
					textParts.push(plainLine);
				}
			} else if (ln === "tbl") {
				const trs = getChildrenByLocalName(child, "tr");
				const rowHtml = [];
				trs.forEach((tr, rIdx) => {
					const tcs = getChildrenByLocalName(tr, "tc");
					const cells = tcs.map(tc => {
						const cellPs = getChildrenByLocalName(tc, "p").map(extractXmlTextRuns).filter(Boolean);
						return cellPs.join("\n");
					});
					const tag = rIdx === 0 ? "th" : "td";
					rowHtml.push(`<tr>${cells.map(c => `<${tag}>${escHtml(c).replace(/\n/g, "<br>")}</${tag}>`).join("")}</tr>`);
					textParts.push("| " + cells.map(c => c.replace(/\|/g, "\\|").replace(/\n/g, "<br>")).join(" | ") + " |");
					if (rIdx === 0) {
						textParts.push("| " + cells.map(() => "---").join(" | ") + " |");
					}
				});
				if (rowHtml.length) {
					htmlParts.push(`<table>${rowHtml.join("")}</table>`);
				}
			}
		}

		return {
			html: htmlParts.join("\n").replace(/<\/ul>\s*<ul>/g, ""),
			plainText: textParts.join("\n\n").trim()
		};
	}

	async function parseXlsxWithJSZip(arrayBuffer, JSZipLib) {
		const zip = await JSZipLib.loadAsync(arrayBuffer);

		// Shared strings
		const sharedStrings = [];
		const ssEntry = zip.file("xl/sharedStrings.xml");
		if (ssEntry) {
			const ssDoc = parseXml(await ssEntry.async("string"));
			for (const si of getElementsByLocalName(ssDoc, "si")) {
				sharedStrings.push(extractXmlTextRuns(si));
			}
		}

		// Workbook sheet metadata & rels
		const sheetDefs = [];
		const wbEntry = zip.file("xl/workbook.xml");
		const wbRelsEntry = zip.file("xl/_rels/workbook.xml.rels");
		const relMap = new Map();

		if (wbRelsEntry) {
			const relDoc = parseXml(await wbRelsEntry.async("string"));
			for (const rel of getElementsByLocalName(relDoc, "Relationship")) {
				const rid = rel.getAttribute("Id");
				const target = rel.getAttribute("Target") || "";
				if (rid && target) {
					const norm = target.startsWith("/") ? target.slice(1) : (target.startsWith("xl/") ? target : `xl/${target}`);
					relMap.set(rid, norm);
				}
			}
		}

		if (wbEntry) {
			const wbDoc = parseXml(await wbEntry.async("string"));
			const sheets = getElementsByLocalName(wbDoc, "sheet");
			sheets.forEach((sh, idx) => {
				const name = sh.getAttribute("name") || `Sheet ${idx + 1}`;
				const rid = sh.getAttribute("r:id") || sh.getAttribute("id") || "";
				const target = relMap.get(rid) || `xl/worksheets/sheet${idx + 1}.xml`;
				sheetDefs.push({ name, target });
			});
		}

		if (!sheetDefs.length) {
			const fallbackPaths = Object.keys(zip.files)
				.filter(p => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
				.sort((a, b) => {
					const na = parseInt(a.match(/(\d+)/)?.[1] || "0", 10);
					const nb = parseInt(b.match(/(\d+)/)?.[1] || "0", 10);
					return na - nb;
				});
			fallbackPaths.forEach((p, idx) => sheetDefs.push({ name: `Sheet ${idx + 1}`, target: p }));
		}

		const sheets = [];
		for (const def of sheetDefs) {
			const entry = zip.file(def.target);
			if (!entry) continue;
			const sDoc = parseXml(await entry.async("string"));
			if (!sDoc) continue;

			const rows = [];
			for (const rowEl of getElementsByLocalName(sDoc, "row")) {
				const rAttr = parseInt(rowEl.getAttribute("r") || "", 10);
				const rowIdx = !isNaN(rAttr) && rAttr > 0 ? rAttr - 1 : rows.length;
				while (rows.length <= rowIdx) rows.push([]);
				const rowArr = rows[rowIdx];

				let fallbackCol = 0;
				for (const cEl of getChildrenByLocalName(rowEl, "c")) {
					const ref = cEl.getAttribute("r") || "";
					const colMatch = ref.match(/^([A-Z]+)/i);
					const colIdx = colMatch ? colLettersToIndex(colMatch[1].toUpperCase()) : fallbackCol;
					fallbackCol = colIdx + 1;

					const type = cEl.getAttribute("t") || "";
					const vEl = getChildByLocalName(cEl, "v");
					const isEl = getChildByLocalName(cEl, "is");
					let val = "";
					if (type === "s" && vEl) {
						const idx = parseInt(vEl.textContent || "", 10);
						val = !isNaN(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : "";
					} else if (type === "inlineStr" && isEl) {
						val = extractXmlTextRuns(isEl);
					} else if (type === "b" && vEl) {
						val = vEl.textContent === "1" ? "TRUE" : "FALSE";
					} else if (vEl) {
						val = vEl.textContent || "";
					}
					while (rowArr.length <= colIdx) rowArr.push("");
					rowArr[colIdx] = val;
				}
			}
			sheets.push({ name: def.name, rows });
		}

		return { sheets };
	}

	async function parseOdfWithJSZip(arrayBuffer, JSZipLib, ext) {
		const zip = await JSZipLib.loadAsync(arrayBuffer);
		const contentEntry = zip.file("content.xml");
		if (!contentEntry) throw new Error("Missing ODF content.xml");
		const doc = parseXml(await contentEntry.async("string"));
		if (!doc) throw new Error("Invalid ODF content.xml");

		if (ext === "odp") {
			const pages = getElementsByLocalName(doc, "page");
			const slides = pages.map((page, idx) => {
				const paragraphs = [];
				for (const p of getElementsByLocalName(page, "p")) {
					const txt = (p.textContent || "").trim();
					if (txt) paragraphs.push({ text: txt, level: 0 });
				}
				const title = paragraphs.length ? paragraphs[0].text : `Slide ${idx + 1}`;
				const items = paragraphs.length > 1 ? paragraphs.slice(1) : [];
				return {
					index: idx + 1,
					title,
					items,
					tables: [],
					images: [],
					notes: ""
				};
			});
			return { kind: "presentation", slides };
		}

		if (ext === "ods") {
			const sheets = [];
			for (const tbl of getElementsByLocalName(doc, "table")) {
				const name = tbl.getAttribute("table:name") || tbl.getAttribute("name") || `Sheet ${sheets.length + 1}`;
				const rows = [];
				for (const tr of getChildrenByLocalName(tbl, "table-row")) {
					const rowArr = [];
					for (const tc of getChildrenByLocalName(tr, "table-cell")) {
						const rep = parseInt(tc.getAttribute("table:number-columns-repeated") || "1", 10);
						const val = getChildrenByLocalName(tc, "p").map(p => (p.textContent || "").trim()).join(" ");
						const count = (!val && rep > 16) ? 1 : Math.min(rep, 32);
						for (let c = 0; c < count; c++) rowArr.push(val);
					}
					if (rowArr.some(Boolean) || rows.length > 0) rows.push(rowArr);
				}
				sheets.push({ name, rows });
			}
			return { kind: "spreadsheet", sheets };
		}

		// ODT text/document
		const bodyText = getElementsByLocalName(doc, "text")[0] || doc.documentElement;
		const htmlParts = [];
		const textParts = [];
		for (const el of Array.from(bodyText.childNodes || [])) {
			if (el.nodeType !== 1) continue;
			const ln = el.localName || el.nodeName?.split(":").pop();
			if (ln === "h") {
				const lvl = Math.min(6, Math.max(1, parseInt(el.getAttribute("text:outline-level") || "2", 10)));
				const txt = (el.textContent || "").trim();
				if (txt) {
					htmlParts.push(`<h${lvl}>${escHtml(txt)}</h${lvl}>`);
					textParts.push(`${"#".repeat(lvl)} ${txt}`);
				}
			} else if (ln === "p") {
				const txt = (el.textContent || "").trim();
				htmlParts.push(`<p>${escHtml(txt) || "&nbsp;"}</p>`);
				if (txt) textParts.push(txt);
			} else if (ln === "list") {
				const lis = getElementsByLocalName(el, "p").map(p => (p.textContent || "").trim()).filter(Boolean);
				if (lis.length) {
					htmlParts.push(`<ul>${lis.map(li => `<li>${escHtml(li)}</li>`).join("")}</ul>`);
					lis.forEach(li => textParts.push(`- ${li}`));
				}
			} else if (ln === "table") {
				const trs = getChildrenByLocalName(el, "table-row");
				const rowHtml = trs.map((tr, rIdx) => {
					const cells = getChildrenByLocalName(tr, "table-cell").map(tc => (tc.textContent || "").trim());
					const tag = rIdx === 0 ? "th" : "td";
					return `<tr>${cells.map(c => `<${tag}>${escHtml(c)}</${tag}>`).join("")}</tr>`;
				});
				if (rowHtml.length) htmlParts.push(`<table>${rowHtml.join("")}</table>`);
			}
		}
		return { kind: "word", html: htmlParts.join("\n"), plainText: textParts.join("\n\n") };
	}

	async function parsePptxWithJSZip(arrayBuffer, JSZipLib) {
		const zip = await JSZipLib.loadAsync(arrayBuffer);

		// Resolve true slide order from presentation.xml + presentation.xml.rels
		let orderedSlidePaths = [];
		const presEntry = zip.file("ppt/presentation.xml");
		const presRelsEntry = zip.file("ppt/_rels/presentation.xml.rels");
		if (presEntry && presRelsEntry) {
			const relDoc = parseXml(await presRelsEntry.async("string"));
			const presDoc = parseXml(await presEntry.async("string"));
			const relMap = new Map();
			for (const rel of getElementsByLocalName(relDoc, "Relationship")) {
				const rid = rel.getAttribute("Id");
				const target = rel.getAttribute("Target") || "";
				if (rid && target) {
					const norm = target.startsWith("/") ? target.slice(1) : (target.startsWith("ppt/") ? target : `ppt/${target}`);
					relMap.set(rid, norm);
				}
			}
			for (const sldId of getElementsByLocalName(presDoc, "sldId")) {
				const rid = sldId.getAttribute("r:id") || sldId.getAttribute("id") || "";
				const target = relMap.get(rid);
				if (target && zip.file(target)) orderedSlidePaths.push(target);
			}
		}

		if (!orderedSlidePaths.length) {
			orderedSlidePaths = Object.keys(zip.files)
				.filter(p => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
				.sort((a, b) => {
					const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
					const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
					return na - nb;
				});
		}

		const slides = [];
		for (let i = 0; i < orderedSlidePaths.length; i++) {
			const slidePath = orderedSlidePaths[i];
			const slideEntry = zip.file(slidePath);
			if (!slideEntry) continue;
			const slideDoc = parseXml(await slideEntry.async("string"));
			if (!slideDoc) continue;

			const slideFileName = slidePath.split("/").pop();
			const relsPath = `ppt/slides/_rels/${slideFileName}.rels`;
			const slideRelsEntry = zip.file(relsPath);
			const relTargets = new Map();
			let notesPath = "";

			if (slideRelsEntry) {
				const relDoc = parseXml(await slideRelsEntry.async("string"));
				for (const rel of getElementsByLocalName(relDoc, "Relationship")) {
					const rid = rel.getAttribute("Id");
					const type = rel.getAttribute("Type") || "";
					const target = rel.getAttribute("Target") || "";
					if (!rid || !target) continue;
					const resolved = target.startsWith("../") ? `ppt/${target.replace(/^(\.\.\/)+/, "")}` : (target.startsWith("/") ? target.slice(1) : `ppt/slides/${target}`);
					relTargets.set(rid, resolved);
					if (type.includes("notesSlide")) {
						notesPath = resolved;
					}
				}
			}

			let title = "";
			const items = [];
			const tables = [];
			const images = [];

			// Walk shapes cleanly preserving placeholder roles (title vs body)
			const spTree = getElementsByLocalName(slideDoc, "spTree")[0] || slideDoc.documentElement;
			for (const child of Array.from(spTree.childNodes || [])) {
				if (child.nodeType !== 1) continue;
				const ln = child.localName || child.nodeName?.split(":").pop();

				if (ln === "sp" || ln === "grpSp") {
					const nvPr = getElementsByLocalName(child, "nvPr")[0];
					const ph = nvPr ? getChildByLocalName(nvPr, "ph") : null;
					const phType = ph?.getAttribute("type") || "";
					const isTitleShape = phType === "title" || phType === "ctrTitle";

					for (const pEl of getElementsByLocalName(child, "p")) {
						const pPr = getChildByLocalName(pEl, "pPr");
						const lvl = Math.min(4, Math.max(0, parseInt(pPr?.getAttribute("lvl") || "0", 10) || 0));
						const text = extractXmlTextRuns(pEl).trim();
						if (!text) continue;
						if (isTitleShape && !title) {
							title = text;
						} else if (isTitleShape) {
							items.push({ text, level: 0, isSubtitle: true });
						} else {
							items.push({ text, level: lvl });
						}
					}
				} else if (ln === "pic") {
					const blip = getElementsByLocalName(child, "blip")[0];
					const embedId = blip?.getAttribute("r:embed") || blip?.getAttribute("embed") || "";
					const mediaPath = relTargets.get(embedId);
					if (mediaPath && zip.file(mediaPath)) {
						try {
							const buf = await zip.file(mediaPath).async("uint8array");
							const mExt = mediaPath.split(".").pop()?.toLowerCase() || "png";
							const mime = mExt === "jpg" ? "image/jpeg" : `image/${mExt === "svg" ? "svg+xml" : mExt}`;
							images.push({ name: mediaPath.split("/").pop(), data: buf, mime });
						} catch (_) { }
					}
				} else if (ln === "graphicFrame") {
					for (const tbl of getElementsByLocalName(child, "tbl")) {
						const rows = getChildrenByLocalName(tbl, "tr").map(tr =>
							getChildrenByLocalName(tr, "tc").map(tc =>
								getElementsByLocalName(tc, "p").map(extractXmlTextRuns).join(" ").trim()
							)
						);
						if (rows.length) tables.push(rows);
					}
				}
			}

			// Speaker notes
			let notes = "";
			if (notesPath && zip.file(notesPath)) {
				try {
					const notesDoc = parseXml(await zip.file(notesPath).async("string"));
					const noteLines = [];
					for (const pEl of getElementsByLocalName(notesDoc, "p")) {
						const t = extractXmlTextRuns(pEl).trim();
						if (t && !/^\d+$/.test(t)) noteLines.push(t);
					}
					notes = noteLines.join("\n");
				} catch (_) { }
			}

			if (!title && items.length > 0 && !items[0].level) {
				title = items[0].text;
			}

			slides.push({
				index: i + 1,
				title: title || `Slide ${i + 1}`,
				items,
				tables,
				images,
				notes
			});
		}

		return { slides };
	}

	// ============================================================
	// MARKDOWN EXPORT HELPERS (EXTRACT NOTE FROM DOC)
	// ============================================================

	function spreadsheetToMarkdown(sheet) {
		if (!sheet || !Array.isArray(sheet.rows) || !sheet.rows.length) return "";
		const maxCols = Math.max(...sheet.rows.map(r => r.length), 1);
		const norm = sheet.rows.map(r => {
			const copy = r.slice(0, maxCols);
			while (copy.length < maxCols) copy.push("");
			return copy.map(c => String(c ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>"));
		});
		const lines = [];
		lines.push(`# ${sheet.name || "Sheet"}`);
		lines.push("");
		lines.push("| " + norm[0].join(" | ") + " |");
		lines.push("| " + norm[0].map(() => "---").join(" | ") + " |");
		for (let i = 1; i < Math.min(norm.length, 500); i++) {
			lines.push("| " + norm[i].join(" | ") + " |");
		}
		return lines.join("\n");
	}

	function slidesToMarkdown(fileName, slides) {
		const lines = [`# ${fileName}`, ""];
		(slides || []).forEach(s => {
			lines.push(`## Slide ${s.index}: ${s.title}`);
			lines.push("");
			(s.items || []).forEach(it => {
				if (it.text === s.title && lines[lines.length - 2]?.includes(s.title)) return;
				const indent = "  ".repeat(it.level || 0);
				lines.push(`${indent}- ${it.text}`);
			});
			(s.tables || []).forEach(tbl => {
				if (!tbl.length) return;
				lines.push("");
				lines.push("| " + tbl[0].join(" | ") + " |");
				lines.push("| " + tbl[0].map(() => "---").join(" | ") + " |");
				for (let r = 1; r < tbl.length; r++) {
					lines.push("| " + tbl[r].join(" | ") + " |");
				}
			});
			if (s.notes) {
				lines.push("");
				lines.push(`> **Speaker Notes:** ${s.notes.replace(/\n+/g, " ")}`);
			}
			lines.push("");
		});
		return lines.join("\n");
	}

	// ============================================================
	// BROWSER UI RENDERER
	// ============================================================

	function buildControlBtn(iconName, label, title, onClick, extraClass = "") {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = `control-btn ${extraClass}`.trim();
		btn.title = title || label;
		btn.innerHTML = `${iconName ? `<i data-lucide="${iconName}" size="14"></i>` : ""}${label ? `<span>${escHtml(label)}</span>` : ""}`;
		btn.onclick = onClick;
		return btn;
	}

	async function renderDocument(wrapperEl, file) {
		if (!wrapperEl || !file) return;
		const myToken = ++activeRenderToken;
		revokeActiveUrls();

		const infoEl = document.getElementById("docViewerInfo");
		const badgeEl = document.getElementById("docViewerBadge");
		const controlsEl = document.getElementById("docViewerControls");
		const bodyEl = document.getElementById("docViewerBody");
		if (!bodyEl) return;

		const ext = (file.name.split(".").pop() || "").toLowerCase();
		const category = global.KeepLocalMarkdown?.getDocumentCategory
			? global.KeepLocalMarkdown.getDocumentCategory(file.name)
			: "";
		const mimeType = file.mimeType || (global.KeepLocalMarkdown?.getDocumentMimeType
			? global.KeepLocalMarkdown.getDocumentMimeType(file.name)
			: "application/octet-stream");

		if (badgeEl) {
			badgeEl.textContent = ext.toUpperCase() || "FILE";
			badgeEl.className = `doc-viewer-badge doc-badge-${category || "generic"}`;
		}
		if (controlsEl) controlsEl.innerHTML = "";
		bodyEl.innerHTML = `<div class="doc-viewer-loading"><div class="editor-loading-spinner"></div><span>Rendering ${escHtml(file.name)}…</span></div>`;

		const blob = await toBlob(file, mimeType);
		if (myToken !== activeRenderToken) return;

		const sizeStr = formatBytes(blob.size);
		if (infoEl) infoEl.textContent = sizeStr ? `${file.name} • ${sizeStr}` : file.name;

		const downloadFile = () => {
			const dlUrl = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = dlUrl;
			a.download = file.name;
			document.body.appendChild(a);
			a.click();
			setTimeout(() => {
				a.remove();
				URL.revokeObjectURL(dlUrl);
			}, 1000);
		};

		const saveAsMarkdownNote = async (mdContent) => {
			if (!mdContent || !global.KeepLocalAPI?.addFileWithContent) return;
			const base = file.name.replace(/\.[^.]+$/, "");
			await global.KeepLocalAPI.addFileWithContent(`${base}.md`, mdContent);
		};

		// ---- 1. PDF VIEWER ----
		if (category === "pdf") {
			const blobUrl = trackObjectUrl(URL.createObjectURL(blob));
			if (controlsEl) {
				controlsEl.appendChild(buildControlBtn("external-link", "New Tab", "Open PDF in new browser tab", () => {
					window.open(blobUrl, "_blank", "noopener");
				}));
				controlsEl.appendChild(buildControlBtn("download", "Download", "Download PDF", downloadFile));
			}

			bodyEl.innerHTML = "";
			const wrap = document.createElement("div");
			wrap.className = "doc-pdf-container";
			const iframe = document.createElement("iframe");
			iframe.className = "doc-pdf-frame";
			iframe.src = blobUrl;
			iframe.title = file.name;
			wrap.appendChild(iframe);
			bodyEl.appendChild(wrap);
			if (window.lucide) window.lucide.createIcons();
			return { statusText: "PDF Viewer", cursorText: sizeStr || "PDF" };
		}

		// ---- 2. WORD / TEXT DOCUMENT VIEWER (.docx, .doc, .odt, .rtf) ----
		if (category === "word") {
			const buf = await toArrayBuffer(file);
			if (myToken !== activeRenderToken) return;

			let htmlContent = "";
			let extractedText = "";
			let fallbackBanner = "";
			let wordZoom = 1;

			if (ext === "docx") {
				try {
					await loadExternalScript(CDN_SCRIPTS.mammoth);
					if (myToken !== activeRenderToken) return;
					if (global.mammoth && typeof global.mammoth.convertToHtml === "function") {
						const res = await global.mammoth.convertToHtml({ arrayBuffer: buf });
						htmlContent = sanitizeRichHtml(res.value || "");
						const rawRes = await global.mammoth.extractRawText({ arrayBuffer: buf });
						extractedText = (rawRes.value || "").trim();
					}
				} catch (_) { }

				if (!htmlContent && global.JSZip) {
					try {
						const parsed = await parseDocxWithJSZip(buf, global.JSZip);
						htmlContent = parsed.html;
						extractedText = parsed.plainText;
						fallbackBanner = "Rendered using offline DOCX reader.";
					} catch (err) {
						fallbackBanner = "Could not parse DOCX structure: " + (err.message || err);
					}
				}
			} else if (ext === "odt" && global.JSZip) {
				try {
					const parsed = await parseOdfWithJSZip(buf, global.JSZip, "odt");
					htmlContent = parsed.html;
					extractedText = parsed.plainText;
				} catch (err) {
					fallbackBanner = "Could not parse ODT file: " + (err.message || err);
				}
			} else if (ext === "rtf") {
				const rtfRaw = typeof file.content === "string"
					? file.content
					: new TextDecoder("latin1").decode(new Uint8Array(buf));
				extractedText = stripRtf(rtfRaw);
				htmlContent = extractedText
					.split(/\n{2,}/)
					.map(p => `<p>${escHtml(p).replace(/\n/g, "<br>")}</p>`)
					.join("");
			} else if (ext === "doc") {
				extractedText = extractLegacyOfficeText(new Uint8Array(buf));
				fallbackBanner = "Legacy binary .doc format — showing extracted text preview. Download or convert to .docx/.pdf for full formatting.";
				htmlContent = extractedText
					? extractedText.split(/\n{2,}/).map(p => `<p>${escHtml(p).replace(/\n/g, "<br>")}</p>`).join("")
					: `<p class="doc-empty-note">No readable text could be extracted from this legacy .doc binary file.</p>`;
			}

			if (myToken !== activeRenderToken) return;

			bodyEl.innerHTML = "";
			const scrollArea = document.createElement("div");
			scrollArea.className = "doc-word-scroll";

			if (fallbackBanner) {
				const banner = document.createElement("div");
				banner.className = "doc-info-banner";
				banner.innerHTML = `<i data-lucide="info" size="14"></i><span>${escHtml(fallbackBanner)}</span>`;
				scrollArea.appendChild(banner);
			}

			const paper = document.createElement("article");
			paper.className = "doc-word-paper";
			paper.innerHTML = htmlContent || `<p class="doc-empty-note">Empty document.</p>`;
			scrollArea.appendChild(paper);
			bodyEl.appendChild(scrollArea);

			if (controlsEl) {
				controlsEl.appendChild(buildControlBtn("zoom-out", "", "Zoom out", () => {
					wordZoom = Math.max(0.7, +(wordZoom - 0.1).toFixed(2));
					paper.style.fontSize = `${Math.round(15 * wordZoom)}px`;
				}));
				controlsEl.appendChild(buildControlBtn("zoom-in", "", "Zoom in", () => {
					wordZoom = Math.min(1.6, +(wordZoom + 0.1).toFixed(2));
					paper.style.fontSize = `${Math.round(15 * wordZoom)}px`;
				}));
				if (extractedText) {
					controlsEl.appendChild(buildControlBtn("file-plus", "Save as .md", "Extract text into a new Markdown note", () => {
						saveAsMarkdownNote(`# ${file.name}\n\n${extractedText}`);
					}));
				}
				controlsEl.appendChild(buildControlBtn("download", "Download", "Download file", downloadFile));
			}

			if (window.lucide) window.lucide.createIcons();
			return { statusText: `${ext.toUpperCase()} Viewer`, cursorText: sizeStr || ext.toUpperCase() };
		}

		// ---- 3. SPREADSHEET VIEWER (.xls, .xlsx, .ods, .csv, .tsv) ----
		if (category === "spreadsheet") {
			let sheets = [];
			let fallbackBanner = "";

			if (ext === "csv" || ext === "tsv") {
				const raw = typeof file.content === "string"
					? file.content
					: new TextDecoder().decode(new Uint8Array(await toArrayBuffer(file)));
				const rows = parseCsvTable(raw, ext === "tsv" ? "\t" : ",");
				sheets = [{ name: file.name, rows }];
			} else {
				const buf = await toArrayBuffer(file);
				if (myToken !== activeRenderToken) return;
				try {
					await loadExternalScript(CDN_SCRIPTS.xlsx);
					if (myToken !== activeRenderToken) return;
					if (global.XLSX && typeof global.XLSX.read === "function") {
						const wb = global.XLSX.read(new Uint8Array(buf), { type: "array" });
						sheets = (wb.SheetNames || []).map(name => ({
							name,
							rows: global.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "" })
						}));
						if (!sheets.some(s => s.rows && s.rows.length)) {
							sheets = [];
						}
					}
				} catch (_) { }

				if (!sheets.length && global.JSZip) {
					if (ext === "xlsx") {
						try {
							const parsed = await parseXlsxWithJSZip(buf, global.JSZip);
							sheets = parsed.sheets;
							fallbackBanner = "Rendered using offline XLSX reader.";
						} catch (err) {
							fallbackBanner = "Could not parse XLSX workbook: " + (err.message || err);
						}
					} else if (ext === "ods") {
						try {
							const parsed = await parseOdfWithJSZip(buf, global.JSZip, "ods");
							sheets = parsed.sheets;
						} catch (err) {
							fallbackBanner = "Could not parse ODS workbook: " + (err.message || err);
						}
					}
				}

				if (!sheets.length && ext === "xls") {
					const txt = extractLegacyOfficeText(new Uint8Array(buf));
					if (txt) {
						sheets = [{ name: "Extracted Text", rows: txt.split(/\n+/).map(line => [line]) }];
						fallbackBanner = "Legacy binary .xls requires online SheetJS for grid formatting; showing extracted text.";
					}
				}
			}

			if (myToken !== activeRenderToken) return;
			bodyEl.innerHTML = "";

			if (!sheets.length) {
				bodyEl.innerHTML = `<div class="doc-empty-state"><i data-lucide="table" size="36"></i><p>Could not render spreadsheet preview</p><small>${escHtml(fallbackBanner || "Download the file to inspect locally.")}</small></div>`;
				if (controlsEl) controlsEl.appendChild(buildControlBtn("download", "Download", "Download spreadsheet", downloadFile));
				if (window.lucide) window.lucide.createIcons();
				return { statusText: `${ext.toUpperCase()} Viewer`, cursorText: sizeStr || ext.toUpperCase() };
			}

			let activeSheetIdx = 0;
			let filterQuery = "";

			const container = document.createElement("div");
			container.className = "doc-sheet-container";

			if (fallbackBanner) {
				const banner = document.createElement("div");
				banner.className = "doc-info-banner";
				banner.innerHTML = `<i data-lucide="info" size="14"></i><span>${escHtml(fallbackBanner)}</span>`;
				container.appendChild(banner);
			}

			const subbar = document.createElement("div");
			subbar.className = "doc-sheet-subbar";

			const tabsWrap = document.createElement("div");
			tabsWrap.className = "doc-sheet-tabs";

			const filterInput = document.createElement("input");
			filterInput.className = "doc-sheet-filter";
			filterInput.type = "search";
			filterInput.placeholder = "Filter rows…";
			filterInput.oninput = () => {
				filterQuery = filterInput.value.trim().toLowerCase();
				renderActiveSheet();
			};

			subbar.appendChild(tabsWrap);
			subbar.appendChild(filterInput);
			container.appendChild(subbar);

			const tableWrap = document.createElement("div");
			tableWrap.className = "doc-sheet-table-wrap";
			container.appendChild(tableWrap);
			bodyEl.appendChild(container);

			const renderSheetTabs = () => {
				tabsWrap.innerHTML = "";
				sheets.forEach((sh, idx) => {
					const btn = document.createElement("button");
					btn.type = "button";
					btn.className = `doc-sheet-tab${idx === activeSheetIdx ? " active" : ""}`;
					btn.textContent = sh.name || `Sheet ${idx + 1}`;
					btn.onclick = () => {
						activeSheetIdx = idx;
						renderSheetTabs();
						renderActiveSheet();
					};
					tabsWrap.appendChild(btn);
				});
			};

			const renderActiveSheet = () => {
				const sheet = sheets[activeSheetIdx] || { rows: [] };
				const rows = sheet.rows || [];
				if (!rows.length) {
					tableWrap.innerHTML = `<div class="doc-empty-note" style="padding:24px;">Empty sheet</div>`;
					return;
				}
				const maxCols = Math.min(80, Math.max(...rows.slice(0, 500).map(r => (r || []).length), 1));
				const filtered = filterQuery
					? rows.filter((r, i) => i === 0 || (r || []).some(c => String(c ?? "").toLowerCase().includes(filterQuery)))
					: rows;

				const displayLimit = 600;
				const slice = filtered.slice(0, displayLimit);

				const tbl = document.createElement("table");
				tbl.className = "doc-sheet-table";

				const thead = document.createElement("thead");
				const headTr = document.createElement("tr");
				const corner = document.createElement("th");
				corner.className = "doc-sheet-rownum";
				corner.textContent = "#";
				headTr.appendChild(corner);

				const colLetter = (n) => {
					let s = "";
					let v = n + 1;
					while (v > 0) {
						const rem = (v - 1) % 26;
						s = String.fromCharCode(65 + rem) + s;
						v = Math.floor((v - 1) / 26);
					}
					return s;
				};

				for (let c = 0; c < maxCols; c++) {
					const th = document.createElement("th");
					th.textContent = colLetter(c);
					headTr.appendChild(th);
				}
				thead.appendChild(headTr);
				tbl.appendChild(thead);

				const tbody = document.createElement("tbody");
				slice.forEach((r, rIdx) => {
					const tr = document.createElement("tr");
					if (rIdx === 0) tr.className = "doc-sheet-first-row";
					const rn = document.createElement("td");
					rn.className = "doc-sheet-rownum";
					rn.textContent = String(rIdx + 1);
					tr.appendChild(rn);

					for (let c = 0; c < maxCols; c++) {
						const td = document.createElement("td");
						const rawVal = r && r[c] !== undefined && r[c] !== null ? String(r[c]) : "";
						td.textContent = rawVal;
						if (rawVal.length > 40) td.title = rawVal;
						tr.appendChild(td);
					}
					tbody.appendChild(tr);
				});
				tbl.appendChild(tbody);
				tableWrap.innerHTML = "";
				tableWrap.appendChild(tbl);

				if (filtered.length > displayLimit) {
					const note = document.createElement("div");
					note.className = "doc-sheet-truncated";
					note.textContent = `Showing first ${displayLimit} of ${filtered.length} rows. Use the filter box above to narrow rows or Download for the full workbook.`;
					tableWrap.appendChild(note);
				}
			};

			renderSheetTabs();
			renderActiveSheet();

			if (controlsEl) {
				if (ext === "csv" || ext === "tsv") {
					controlsEl.appendChild(buildControlBtn("code-2", "Edit Raw", "Switch back to Raw Text editor", () => {
						if (global.KeepLocalAPI?.exitCsvPreview) {
							global.KeepLocalAPI.exitCsvPreview();
						}
					}));
				}
				controlsEl.appendChild(buildControlBtn("file-plus", "Save as .md", "Save active sheet as Markdown table note", () => {
					saveAsMarkdownNote(spreadsheetToMarkdown(sheets[activeSheetIdx]));
				}));
				controlsEl.appendChild(buildControlBtn("download", "Download", "Download file", downloadFile));
			}

			if (window.lucide) window.lucide.createIcons();
			const shCount = `${sheets.length} sheet${sheets.length === 1 ? "" : "s"}`;
			return { statusText: `${ext.toUpperCase()} Viewer`, cursorText: `${shCount}${sizeStr ? " • " + sizeStr : ""}` };
		}

		// ---- 4. PRESENTATION VIEWER (.pptx, .ppt, .odp) ----
		if (category === "presentation") {
			const buf = await toArrayBuffer(file);
			if (myToken !== activeRenderToken) return;

			let slides = [];
			let fallbackBanner = "";

			if (ext === "pptx" && global.JSZip) {
				try {
					const parsed = await parsePptxWithJSZip(buf, global.JSZip);
					slides = parsed.slides || [];
				} catch (err) {
					fallbackBanner = "Could not parse PPTX deck: " + (err.message || err);
				}
			} else if (ext === "odp" && global.JSZip) {
				try {
					const parsed = await parseOdfWithJSZip(buf, global.JSZip, "odp");
					slides = parsed.slides || [];
				} catch (err) {
					fallbackBanner = "Could not parse ODP presentation: " + (err.message || err);
				}
			} else if (ext === "ppt") {
				const txt = extractLegacyOfficeText(new Uint8Array(buf));
				fallbackBanner = "Legacy binary .ppt format — showing extracted text slide preview. Download or convert to .pptx/.pdf for full visuals.";
				if (txt) {
					slides = [{
						index: 1,
						title: file.name,
						items: txt.split(/\n+/).map(t => ({ text: t, level: 0 })),
						tables: [],
						images: [],
						notes: ""
					}];
				}
			}

			if (myToken !== activeRenderToken) return;
			bodyEl.innerHTML = "";

			if (!slides.length) {
				bodyEl.innerHTML = `<div class="doc-empty-state"><i data-lucide="presentation" size="36"></i><p>No slides found in presentation</p><small>${escHtml(fallbackBanner || "Download the file to open in your presentation app.")}</small></div>`;
				if (controlsEl) controlsEl.appendChild(buildControlBtn("download", "Download", "Download presentation", downloadFile));
				if (window.lucide) window.lucide.createIcons();
				return { statusText: `${ext.toUpperCase()} Viewer`, cursorText: sizeStr || ext.toUpperCase() };
			}

			let curSlide = 0;
			const deck = document.createElement("div");
			deck.className = "doc-deck-container";

			if (fallbackBanner) {
				const banner = document.createElement("div");
				banner.className = "doc-info-banner";
				banner.innerHTML = `<i data-lucide="info" size="14"></i><span>${escHtml(fallbackBanner)}</span>`;
				deck.appendChild(banner);
			}

			const stageWrap = document.createElement("div");
			stageWrap.className = "doc-deck-stage";
			const stripWrap = document.createElement("div");
			stripWrap.className = "doc-deck-strip";
			deck.appendChild(stageWrap);
			deck.appendChild(stripWrap);
			bodyEl.appendChild(deck);

			const counterEl = document.createElement("span");
			counterEl.className = "doc-deck-counter";

			const renderSlideStage = () => {
				const slide = slides[curSlide] || slides[0];
				counterEl.textContent = `Slide ${curSlide + 1} / ${slides.length}`;
				stageWrap.innerHTML = "";

				const card = document.createElement("div");
				card.className = "doc-slide-card";

				const hdr = document.createElement("div");
				hdr.className = "doc-slide-header";
				const titleEl = document.createElement("h2");
				titleEl.className = "doc-slide-title";
				titleEl.textContent = slide.title || `Slide ${slide.index}`;
				const numTag = document.createElement("span");
				numTag.className = "doc-slide-num";
				numTag.textContent = `#${slide.index}`;
				hdr.appendChild(titleEl);
				hdr.appendChild(numTag);
				card.appendChild(hdr);

				const contentGrid = document.createElement("div");
				contentGrid.className = `doc-slide-body${slide.images?.length ? " has-images" : ""}`;

				if (slide.items?.length || slide.tables?.length) {
					const textCol = document.createElement("div");
					textCol.className = "doc-slide-text-col";

					if (slide.items?.length) {
						const ul = document.createElement("ul");
						ul.className = "doc-slide-bullets";
						slide.items.forEach(it => {
							if (it.text === slide.title && !it.isSubtitle) return;
							const li = document.createElement("li");
							li.style.marginLeft = `${(it.level || 0) * 18}px`;
							li.textContent = it.text;
							ul.appendChild(li);
						});
						if (ul.children.length) textCol.appendChild(ul);
					}

					(slide.tables || []).forEach(rows => {
						const t = document.createElement("table");
						t.className = "doc-slide-table";
						rows.forEach((r, rIdx) => {
							const tr = document.createElement("tr");
							r.forEach(cell => {
								const el = document.createElement(rIdx === 0 ? "th" : "td");
								el.textContent = cell;
								tr.appendChild(el);
							});
							t.appendChild(tr);
						});
						textCol.appendChild(t);
					});
					contentGrid.appendChild(textCol);
				}

				if (slide.images?.length) {
					const imgCol = document.createElement("div");
					imgCol.className = "doc-slide-images";
					slide.images.forEach(im => {
						const imBlob = new Blob([im.data], { type: im.mime });
						const imUrl = trackObjectUrl(URL.createObjectURL(imBlob));
						const imgEl = document.createElement("img");
						imgEl.src = imUrl;
						imgEl.alt = im.name || "Slide image";
						imgCol.appendChild(imgEl);
					});
					contentGrid.appendChild(imgCol);
				}

				card.appendChild(contentGrid);
				stageWrap.appendChild(card);

				if (slide.notes) {
					const notesBox = document.createElement("div");
					notesBox.className = "doc-slide-notes";
					notesBox.innerHTML = `<b>Speaker Notes</b><div>${escHtml(slide.notes).replace(/\n/g, "<br>")}</div>`;
					stageWrap.appendChild(notesBox);
				}

				stripWrap.querySelectorAll(".doc-slide-thumb").forEach((el, idx) => {
					el.classList.toggle("active", idx === curSlide);
				});
			};

			slides.forEach((s, idx) => {
				const thumb = document.createElement("button");
				thumb.type = "button";
				thumb.className = `doc-slide-thumb${idx === curSlide ? " active" : ""}`;
				thumb.innerHTML = `<span class="doc-thumb-idx">${idx + 1}</span><span class="doc-thumb-title">${escHtml(s.title)}</span>`;
				thumb.onclick = () => {
					curSlide = idx;
					renderSlideStage();
				};
				stripWrap.appendChild(thumb);
			});

			renderSlideStage();

			if (controlsEl) {
				controlsEl.appendChild(buildControlBtn("chevron-left", "", "Previous slide", () => {
					if (curSlide > 0) { curSlide--; renderSlideStage(); }
				}));
				controlsEl.appendChild(counterEl);
				controlsEl.appendChild(buildControlBtn("chevron-right", "", "Next slide", () => {
					if (curSlide < slides.length - 1) { curSlide++; renderSlideStage(); }
				}));
				controlsEl.appendChild(buildControlBtn("file-plus", "Save as .md", "Export slides into a Markdown note", () => {
					saveAsMarkdownNote(slidesToMarkdown(file.name, slides));
				}));
				controlsEl.appendChild(buildControlBtn("download", "Download", "Download presentation", downloadFile));
			}

			if (window.lucide) window.lucide.createIcons();
			return { statusText: `${ext.toUpperCase()} Viewer`, cursorText: `${slides.length} slide${slides.length === 1 ? "" : "s"}${sizeStr ? " • " + sizeStr : ""}` };
		}

		// ---- 5. AUDIO & VIDEO PLAYER ----
		if (category === "audio" || category === "video") {
			const mediaUrl = trackObjectUrl(URL.createObjectURL(blob));
			if (controlsEl) {
				controlsEl.appendChild(buildControlBtn("download", "Download", "Download media file", downloadFile));
			}
			bodyEl.innerHTML = "";
			const wrap = document.createElement("div");
			wrap.className = "doc-media-container";

			if (category === "video") {
				const vid = document.createElement("video");
				vid.className = "doc-video-player";
				vid.controls = true;
				vid.preload = "metadata";
				vid.src = mediaUrl;
				wrap.appendChild(vid);
			} else {
				const card = document.createElement("div");
				card.className = "doc-audio-card";
				card.innerHTML = `<div class="doc-audio-icon"><i data-lucide="music" size="32"></i></div><div class="doc-audio-name">${escHtml(file.name)}</div><div class="doc-audio-meta">${escHtml(sizeStr || mimeType)}</div>`;
				const aud = document.createElement("audio");
				aud.className = "doc-audio-player";
				aud.controls = true;
				aud.src = mediaUrl;
				card.appendChild(aud);
				wrap.appendChild(card);
			}
			bodyEl.appendChild(wrap);
			if (window.lucide) window.lucide.createIcons();
			return { statusText: category === "video" ? "Video Player" : "Audio Player", cursorText: sizeStr || ext.toUpperCase() };
		}

		// Fallback generic binary download card
		bodyEl.innerHTML = `<div class="doc-empty-state"><i data-lucide="file" size="36"></i><p>${escHtml(file.name)}</p><small>${escHtml(sizeStr || mimeType)}</small></div>`;
		if (controlsEl) controlsEl.appendChild(buildControlBtn("download", "Download", "Download file", downloadFile));
		if (window.lucide) window.lucide.createIcons();
		return { statusText: "File Viewer", cursorText: sizeStr || ext.toUpperCase() };
	}

	function clearViewer() {
		activeRenderToken++;
		revokeActiveUrls();
		if (typeof document !== "undefined") {
			const bodyEl = document.getElementById("docViewerBody");
			if (bodyEl) bodyEl.innerHTML = "";
			const controlsEl = document.getElementById("docViewerControls");
			if (controlsEl) controlsEl.innerHTML = "";
		}
	}

	const KeepLocalViewer = {
		renderDocument,
		clearViewer,
		revokeActiveUrls,
		parseCsvTable,
		stripRtf,
		extractLegacyOfficeText,
		parseDocxWithJSZip,
		parseXlsxWithJSZip,
		parseOdfWithJSZip,
		parsePptxWithJSZip,
		spreadsheetToMarkdown,
		slidesToMarkdown
	};

	global.KeepLocalViewer = KeepLocalViewer;

	if (typeof module !== "undefined" && module.exports) {
		module.exports = KeepLocalViewer;
	}
})(typeof window !== "undefined" ? window : globalThis);
