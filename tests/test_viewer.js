const assert = require("assert");
const KeepLocalViewer = require("../js/viewer.js");

console.log("Running KeepLocalViewer unit tests...");

// Minimal XML DOMParser polyfill for testing OOXML / ODF XML parsing in Node
function decodeXmlEntities(str) {
	return String(str)
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, "\"")
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function makeSimpleXmlDom(xml) {
	const clean = String(xml).replace(/<\?[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "");
	function createElementNode(rawTag, attrsStr) {
		const attrs = {};
		const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
		let am;
		while ((am = attrRe.exec(attrsStr || "")) !== null) {
			attrs[am[1]] = decodeXmlEntities(am[2] !== undefined ? am[2] : am[3]);
		}
		const localName = rawTag.includes(":") ? rawTag.split(":").pop() : rawTag;
		const node = {
			nodeType: 1,
			nodeName: rawTag,
			localName,
			attrs,
			childNodes: [],
			getAttribute(name) {
				if (Object.prototype.hasOwnProperty.call(attrs, name)) return attrs[name];
				const shortName = name.includes(":") ? name.split(":").pop() : name;
				for (const [k, v] of Object.entries(attrs)) {
					if ((k.includes(":") ? k.split(":").pop() : k) === shortName && k === name) return v;
				}
				return null;
			},
			getElementsByTagNameNS(_ns, targetLocal) {
				const hits = [];
				const walk = (n) => {
					for (const ch of n.childNodes) {
						if (ch.nodeType === 1) {
							if (targetLocal === "*" || ch.localName === targetLocal) hits.push(ch);
							walk(ch);
						}
					}
				};
				walk(node);
				return hits;
			},
			getElementsByTagName(targetName) {
				const short = targetName.includes(":") ? targetName.split(":").pop() : targetName;
				return node.getElementsByTagNameNS("*", short);
			}
		};
		Object.defineProperty(node, "textContent", {
			get() {
				return node.childNodes.map(c => c.nodeType === 3 ? c.data : c.textContent).join("");
			}
		});
		return node;
	}

	const root = createElementNode("__doc__", "");
	const stack = [root];
	const tokenRe = /<(\/?)([^\s>/]+)((?:\s+[^\s=]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*)(\/?)>|([^<]+)/g;
	let m;
	while ((m = tokenRe.exec(clean)) !== null) {
		const current = stack[stack.length - 1];
		if (m[5] !== undefined) {
			const txt = decodeXmlEntities(m[5]);
			if (txt) current.childNodes.push({ nodeType: 3, data: txt, textContent: txt });
		} else if (m[1] === "/") {
			if (stack.length > 1) stack.pop();
		} else {
			const el = createElementNode(m[2], m[3]);
			current.childNodes.push(el);
			if (m[4] !== "/") stack.push(el);
		}
	}

	const documentElement = root.childNodes.find(n => n.nodeType === 1) || null;
	return {
		nodeType: 9,
		documentElement,
		childNodes: root.childNodes,
		getElementsByTagNameNS: (ns, ln) => root.getElementsByTagNameNS(ns, ln),
		getElementsByTagName: (ln) => root.getElementsByTagName(ln)
	};
}

global.DOMParser = class {
	parseFromString(str) {
		return makeSimpleXmlDom(str);
	}
};

function createMockJSZip(fileMap) {
	const filesObj = {};
	for (const k of Object.keys(fileMap)) {
		filesObj[k] = { dir: false };
	}
	const makeEntry = (val) => ({
		async async(type) {
			if (type === "string") {
				return typeof val === "string" ? val : Buffer.from(val).toString("utf8");
			}
			if (type === "uint8array") {
				return typeof val === "string" ? new Uint8Array(Buffer.from(val, "utf8")) : new Uint8Array(val);
			}
			return val;
		}
	});
	return {
		loadAsync: async () => ({
			files: filesObj,
			file(path) {
				if (!Object.prototype.hasOwnProperty.call(fileMap, path)) return null;
				return makeEntry(fileMap[path]);
			}
		})
	};
}

(async () => {
	// 1. parseCsvTable tests
	const csv = [
		'Name,Role,"Notes, Extra"',
		'Alice,"Staff ""Lead""","Line 1, Part A"',
		'Bob,Engineer,Simple'
	].join("\r\n");
	const parsedCsv = KeepLocalViewer.parseCsvTable(csv, ",");
	assert.strictEqual(parsedCsv.length, 3, "CSV should parse 3 rows");
	assert.deepStrictEqual(parsedCsv[0], ["Name", "Role", "Notes, Extra"]);
	assert.deepStrictEqual(parsedCsv[1], ["Alice", 'Staff "Lead"', "Line 1, Part A"]);
	assert.deepStrictEqual(parsedCsv[2], ["Bob", "Engineer", "Simple"]);

	const tsv = "ColA\tColB\n10\t20\n";
	const parsedTsv = KeepLocalViewer.parseCsvTable(tsv, "\t");
	assert.deepStrictEqual(parsedTsv, [["ColA", "ColB"], ["10", "20"]]);
	console.log("✓ parseCsvTable tests passed");

	// 2. stripRtf tests
	const rtf = "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\pard\\b Quarterly Report\\b0\\par Revenue rose 18\\'25 in Q3.\\par Second item \\{verified\\}.}";
	const rtfText = KeepLocalViewer.stripRtf(rtf);
	assert.ok(rtfText.includes("Quarterly Report"), "RTF heading extracted");
	assert.ok(rtfText.includes("Revenue rose 18% in Q3."), "RTF hex escape decoded");
	assert.ok(rtfText.includes("Second item {verified}."), "RTF braces unescaped");
	assert.strictEqual(rtfText.includes("Arial"), false, "Font table stripped from RTF body");
	console.log("✓ stripRtf tests passed");

	// 3. extractLegacyOfficeText tests
	const asciiBytes = Buffer.from("\x00\x01\x02Legacy Presentation Summary\x00\xff\xfe", "latin1");
	const utf16Text = "Financial Forecast Q4";
	const utf16Buf = Buffer.alloc(utf16Text.length * 2);
	for (let i = 0; i < utf16Text.length; i++) {
		utf16Buf.writeUInt16LE(utf16Text.charCodeAt(i), i * 2);
	}
	const combinedLegacy = Buffer.concat([asciiBytes, utf16Buf, Buffer.from([0x00, 0x00])]);
	const legacyOut = KeepLocalViewer.extractLegacyOfficeText(combinedLegacy);
	assert.ok(legacyOut.includes("Legacy Presentation Summary"), "Legacy ASCII text extracted");
	assert.ok(legacyOut.includes("Financial Forecast Q4"), "Legacy UTF-16LE text extracted");
	console.log("✓ extractLegacyOfficeText tests passed");

	// 4. parseDocxWithJSZip tests
	const mockDocxZip = createMockJSZip({
		"word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Architecture Plan</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr>
      <w:r><w:t>Offline viewer &amp; &lt;safe&gt;</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Format</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>PDF</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Ready</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`
	});
	const docxRes = await KeepLocalViewer.parseDocxWithJSZip(new ArrayBuffer(0), mockDocxZip);
	assert.ok(docxRes.html.includes("<h1>Architecture Plan</h1>"), "DOCX heading mapped to <h1>");
	assert.ok(docxRes.html.includes("<li>Offline viewer &amp; &lt;safe&gt;</li>"), "DOCX bullet escaped safely");
	assert.ok(docxRes.html.includes("<th>Format</th>") && docxRes.html.includes("<td>PDF</td>"), "DOCX table rendered");
	assert.ok(docxRes.plainText.includes("# Architecture Plan") && docxRes.plainText.includes("| Format | Status |"), "DOCX Markdown plainText generated");
	console.log("✓ parseDocxWithJSZip tests passed");

	// 5. parseXlsxWithJSZip tests
	const mockXlsxZip = createMockJSZip({
		"xl/sharedStrings.xml": `<sst><si><t>Product</t></si><si><t>Units</t></si><si><t>KeepLocal &amp; Notes</t></si></sst>`,
		"xl/workbook.xml": `<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
		"xl/worksheets/sheet1.xml": `<worksheet><sheetData>
			<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
			<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row>
			<row r="3"><c r="A3" t="inlineStr"><is><t>InlineRow</t></is></c><c r="C3" t="b"><v>1</v></c></row>
		</sheetData></worksheet>`
	});
	const xlsxRes = await KeepLocalViewer.parseXlsxWithJSZip(new ArrayBuffer(0), mockXlsxZip);
	assert.strictEqual(xlsxRes.sheets.length, 1);
	assert.strictEqual(xlsxRes.sheets[0].name, "Sales");
	assert.deepStrictEqual(xlsxRes.sheets[0].rows[0], ["Product", "Units"]);
	assert.deepStrictEqual(xlsxRes.sheets[0].rows[1], ["KeepLocal & Notes", "42"]);
	assert.deepStrictEqual(xlsxRes.sheets[0].rows[2], ["InlineRow", "", "TRUE"]);
	const sheetMd = KeepLocalViewer.spreadsheetToMarkdown(xlsxRes.sheets[0]);
	assert.ok(sheetMd.includes("# Sales") && sheetMd.includes("| Product | Units |"), "spreadsheetToMarkdown formats table cleanly");
	console.log("✓ parseXlsxWithJSZip & spreadsheetToMarkdown tests passed");

	// 6. parsePptxWithJSZip tests
	const patchedPptxZip = createMockJSZip({
		"ppt/presentation.xml": `<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
		"ppt/slides/slide1.xml": `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>
			<p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>KeepLocal Roadmap</a:t></a:r></a:p></p:txBody></p:sp>
			<p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:pPr lvl="0"/><a:r><a:t>Local PDF viewer</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:t>Nested point</a:t></a:r></a:p></p:txBody></p:sp>
		</p:spTree></p:cSld></p:sld>`,
		"ppt/slides/_rels/slide1.xml.rels": `<Relationships><Relationship Id="rIdN" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
		"ppt/notesSlides/notesSlide1.xml": `<p:notes xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Remind audience about offline mode</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
		"ppt/slides/slide2.xml": `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>
			<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Metrics</a:t></a:r></a:p></p:txBody></p:sp>
			<p:graphicFrame><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Format</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Support</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:graphicFrame>
		</p:spTree></p:cSld></p:sld>`
	});
	const pptxRes = await KeepLocalViewer.parsePptxWithJSZip(new ArrayBuffer(0), patchedPptxZip);
	assert.strictEqual(pptxRes.slides.length, 2, "Slides follow presentation.xml sldIdLst order");
	assert.strictEqual(pptxRes.slides[0].title, "KeepLocal Roadmap");
	assert.strictEqual(pptxRes.slides[0].items.some(it => it.text === "Nested point" && it.level === 1), true);
	assert.ok(pptxRes.slides[0].notes.includes("offline mode"), "Speaker notes parsed");
	assert.strictEqual(pptxRes.slides[1].title, "Metrics");
	assert.deepStrictEqual(pptxRes.slides[1].tables[0], [["Format", "Support"]]);
	const deckMd = KeepLocalViewer.slidesToMarkdown("roadmap.pptx", pptxRes.slides);
	assert.ok(deckMd.includes("## Slide 1: KeepLocal Roadmap") && deckMd.includes("> **Speaker Notes:** Remind audience about offline mode"));
	console.log("✓ parsePptxWithJSZip & slidesToMarkdown tests passed");

	// 7. parseOdfWithJSZip tests (.odt, .ods, .odp)
	const odtZip = createMockJSZip({
		"content.xml": `<office:document-content><office:body><office:text><text:h text:outline-level="1">ODT Title</text:h><text:p>ODT body paragraph.</text:p></office:text></office:body></office:document-content>`
	});
	const odtRes = await KeepLocalViewer.parseOdfWithJSZip(new ArrayBuffer(0), odtZip, "odt");
	assert.strictEqual(odtRes.kind, "word");
	assert.ok(odtRes.html.includes("<h1>ODT Title</h1>") && odtRes.html.includes("<p>ODT body paragraph.</p>"));

	const odsZip = createMockJSZip({
		"content.xml": `<office:document-content><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`
	});
	const odsRes = await KeepLocalViewer.parseOdfWithJSZip(new ArrayBuffer(0), odsZip, "ods");
	assert.strictEqual(odsRes.kind, "spreadsheet");
	assert.strictEqual(odsRes.sheets[0].name, "Budget");
	assert.deepStrictEqual(odsRes.sheets[0].rows[0], ["Item", "Cost"]);

	const odpZip = createMockJSZip({
		"content.xml": `<office:document-content><office:body><office:presentation><draw:page><text:p>Intro Slide</text:p><text:p>Point One</text:p></draw:page></office:presentation></office:body></office:document-content>`
	});
	const odpRes = await KeepLocalViewer.parseOdfWithJSZip(new ArrayBuffer(0), odpZip, "odp");
	assert.strictEqual(odpRes.kind, "presentation");
	assert.strictEqual(odpRes.slides[0].title, "Intro Slide");
	assert.strictEqual(odpRes.slides[0].items[0].text, "Point One");
	console.log("✓ parseOdfWithJSZip (.odt, .ods, .odp) tests passed");

	console.log("All KeepLocalViewer unit tests passed successfully!");
})();
