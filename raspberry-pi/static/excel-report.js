import { zipFiles } from "./zip.js";

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const officeRelationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNamespace = "http://schemas.openxmlformats.org/package/2006";
const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const secondsPerDay = 86400;
const headerRow = 10;
const firstDataRow = headerRow + 1;

function xml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function cellText(value) {
  // Excel interprets these escape sequences even in cells stored as literal text.
  return xml(value.replace(/_x[\da-f]{4}_/gi, match => `_x005F_${match.slice(1)}`)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "\uFFFD"));
}

const textColor = "FF24362C";
const green = "FF274D37";
const muted = "FF51655A";
const white = "FFFFFFFF";

function font(color, size = 11, extra = "") {
  return `<font>${extra}<sz val="${size}"/><color rgb="${color}"/><name val="Arial"/></font>`;
}

function fill(color) {
  return `<fill><patternFill patternType="solid"><fgColor rgb="${color}"/><bgColor indexed="64"/></patternFill></fill>`;
}

const numberFormats = [
  '[>=0.000694444444444444][h]"h "mm"m";[>0]"<1 min";"0 min"',
  "0.0%",
  "ddd, dd mmm yyyy",
];
const [durationFormat, rateFormat, dateFormat] = numberFormats.map((_, index) => 164 + index);

function cellStyle({ fontId = 0, fillId = 0, format = 0, align = "left", border = 0, wrap = false } = {}) {
  return `<xf numFmtId="${format}" fontId="${fontId}" fillId="${fillId}" borderId="${border}" xfId="0"` +
    ' applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
    `<alignment horizontal="${align}" vertical="center"${wrap ? ' wrapText="1"' : ""}/></xf>`;
}

const styles = {
  normal: cellStyle(),
  title: cellStyle({ fontId: 1 }),
  date: cellStyle({ fontId: 2, format: dateFormat }),
  note: cellStyle({ fontId: 2 }),
  rule: cellStyle({ fillId: 5 }),
  metricLabel: cellStyle({ fontId: 3, fillId: 3 }),
  metricText: cellStyle({ fontId: 4, fillId: 3 }),
  metricDuration: cellStyle({ fontId: 4, fillId: 3, format: durationFormat, align: "right" }),
  metricRate: cellStyle({ fontId: 4, fillId: 3, format: rateFormat, align: "right" }),
  header: cellStyle({ fontId: 5, fillId: 2, align: "center", border: 1 }),
  label: cellStyle({ fontId: 3, wrap: true }),
  labelAlt: cellStyle({ fontId: 3, fillId: 4, wrap: true }),
  duration: cellStyle({ format: durationFormat, align: "right" }),
  durationAlt: cellStyle({ fillId: 4, format: durationFormat, align: "right" }),
  rate: cellStyle({ format: rateFormat, align: "right" }),
  rateAlt: cellStyle({ fillId: 4, format: rateFormat, align: "right" }),
  id: cellStyle({ fontId: 2, wrap: true }),
  idAlt: cellStyle({ fontId: 2, fillId: 4, wrap: true }),
};
const styleIds = Object.fromEntries(Object.keys(styles).map((name, index) => [name, index]));

function stylesXml() {
  const fonts = [font(textColor), font(green, 17, "<b/>"), font(muted), font(green, 11, "<b/>"),
    font(green, 15, "<b/>"), font(white, 11, "<b/>")];
  const fills = ['<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>', fill(green), fill("FFE8EFE5"), fill("FFF4F7F3"), fill("FFCBDACC")];
  const formats = numberFormats.map((format, index) =>
    `<numFmt numFmtId="${164 + index}" formatCode="${xml(format)}"/>`);
  const cellFormats = Object.values(styles);
  return `<styleSheet xmlns="${spreadsheet}">
    <numFmts count="${formats.length}">${formats.join("")}</numFmts>
    <fonts count="${fonts.length}">${fonts.join("")}</fonts>
    <fills count="${fills.length}">${fills.join("")}</fills>
    <borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>
      <border><left/><right style="thin"><color rgb="${white}"/></right><top/><bottom/><diagonal/></border></borders>
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="${cellFormats.length}">${cellFormats.join("")}</cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  </styleSheet>`;
}

function row(number, height, cells) {
  const values = cells.map(([value, style, formula], index) => {
    const address = `${String.fromCharCode(65 + index)}${number}`;
    const id = styleIds[style];
    if (formula) {
      const isText = typeof value !== "number";
      return `<c r="${address}" s="${id}"${isText ? ' t="str"' : ""}>` +
        `<f>${xml(formula)}</f><v>${value === null ? "" : xml(value)}</v></c>`;
    }
    if (value === null) return `<c r="${address}" s="${id}"/>`;
    if (typeof value === "number") return `<c r="${address}" s="${id}"><v>${value}</v></c>`;
    return `<c r="${address}" s="${id}" t="inlineStr"><is><t xml:space="preserve">${cellText(value)}</t></is></c>`;
  });
  return `<row r="${number}" ht="${height}" customHeight="1">${values.join("")}</row>`;
}

function worksheet(report, { title, group, records, hourly = false }) {
  const endColumn = hourly ? "E" : "F";
  const endRow = headerRow + records.length;
  const dateValue = report.date < "1900-03-01" ? report.date :
    Date.parse(`${report.date}T00:00:00Z`) / (secondsPerDay * 1000) + 25569;
  const widths = hourly ? [18, 19, 19, 20, 19] : [36, 19, 19, 20, 19, 36];
  const columns = widths.map((width, index) =>
    `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`);
  const totals = records.reduce((total, item) => {
    total.occupied += item.occupied_seconds;
    total.observed += item.observed_seconds;
    total.monitored += Number(item.observed_seconds > 0);
    return total;
  }, { occupied: 0, observed: 0, monitored: 0 });
  const occupied = totals.occupied / secondsPerDay;
  const observed = totals.observed / secondsPerDay;
  const available = observed - occupied;
  const rate = observed > 0 ? occupied / observed : null;
  const noObservation = observed === 0;
  const countText = records.length ? `${totals.monitored} of ${records.length}` : "No data";
  const headers = [group, "Occupied time", "Available time", "Monitored time", "Occupancy rate"];
  if (!hourly) headers.push("Desk ID");
  const sum = column => `SUM(${column}${firstDataRow}:${column}${endRow})`;
  const count = `COUNTIF(D${firstDataRow}:D${endRow},">0")&" of "&COUNTA(A${firstDataRow}:A${endRow})`;
  const metric = (value, style, formula) => [noObservation ? null : value, style, records.length ? formula : null];

  const rows = [
    row(2, 28, [[title, "title"]]),
    row(3, 20, [[dateValue, "date"], [report.timezone, "note"],
      ...(report.mode === "demo" ? [["Simulated readings", "note"]] : [])]),
    row(4, 3, widths.map(() => [null, "rule"])),
    row(5, 21, [`${group}s monitored`, ...headers.slice(1, 5)].map(label => [label, "metricLabel"])),
    row(6, 29, [
      [countText, "metricText", records.length ? count : null],
      metric(occupied, "metricDuration", `IF(N(D6)>0,${sum("B")},"")`),
      metric(available, "metricDuration", 'IF(N(D6)>0,MAX(0,D6-B6),"")'),
      metric(observed, "metricDuration", `IF(${sum("D")}>0,${sum("D")},"")`),
      metric(rate, "metricRate", 'IF(N(D6)>0,B6/D6,"")'),
    ]),
    row(8, 19, [[noObservation ? "No observations were recorded for this date." :
      "Time adds up across desks and displays in whole minutes. Blank values indicate no observations.", "note"]]),
    row(headerRow, 24, headers.map(label => [label, "header"])),
  ];

  for (const [index, item] of records.entries()) {
    const number = firstDataRow + index;
    const variant = index % 2 ? "Alt" : "";
    const hasObservation = item.observed_seconds > 0;
    const duration = `duration${variant}`;
    const cells = [
      [item.label, `label${variant}`],
      [hasObservation ? item.occupied_seconds / secondsPerDay : null, duration],
      [hasObservation ? (item.observed_seconds - item.occupied_seconds) / secondsPerDay : null, duration,
        `IF(N(D${number})>0,MAX(0,D${number}-B${number}),"")`],
      [hasObservation ? item.observed_seconds / secondsPerDay : null, duration],
      [hasObservation ? item.occupied_seconds / item.observed_seconds : null, `rate${variant}`,
        `IF(N(D${number})>0,B${number}/D${number},"")`],
    ];
    if (!hourly) cells.push([item.id, `id${variant}`]);
    const labelLines = Math.ceil(Math.max(item.label.length, item.id?.length ?? 0) / 28);
    const height = hourly ? 20 : Math.min(400, Math.max(20, 16 * labelLines));
    rows.push(row(number, height, cells));
  }

  const filter = records.length ? `<autoFilter ref="A${headerRow}:${endColumn}${endRow}"/>` : "";
  const rateColor = records.length ? `<conditionalFormatting sqref="E${firstDataRow}:E${endRow}">
    <cfRule type="colorScale" priority="1"><colorScale>
      <cfvo type="num" val="0"/><cfvo type="num" val="0.5"/><cfvo type="num" val="1"/>
      <color rgb="FFF3F6F2"/><color rgb="FFD0E2CC"/><color rgb="FF8FBA90"/>
    </colorScale></cfRule></conditionalFormatting>` : "";
  return `<worksheet xmlns="${spreadsheet}">
    <dimension ref="A1:${endColumn}${endRow}"/>
    <sheetViews><sheetView workbookViewId="0" showGridLines="0" zoomScale="100">
      <pane ySplit="${headerRow}" topLeftCell="A${firstDataRow}" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A${firstDataRow}" sqref="A${firstDataRow}"/>
    </sheetView></sheetViews>
    <sheetFormatPr defaultRowHeight="18"/>
    <cols>${columns.join("")}</cols>
    <sheetData>${rows.join("")}</sheetData>
    ${filter}${rateColor}
  </worksheet>`;
}

function relationships(entries) {
  const links = entries.map(([type, target], index) =>
    `<Relationship Id="rId${index + 1}" Type="${officeRelationships}/${type}" Target="${target}"/>`);
  return `<Relationships xmlns="${packageNamespace}/relationships">${links.join("")}</Relationships>`;
}

export function createExcelReport(report) {
  const sheets = [
    worksheet(report, { title: "Desk occupancy", group: "Desk", records: report.desks }),
    worksheet(report, { title: "Occupancy by hour", group: "Hour", records: report.hours, hourly: true }),
  ];
  const files = {
    "[Content_Types].xml": `<Types xmlns="${packageNamespace}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="${contentType}.styles+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${contentType}.worksheet+xml"/>
      <Override PartName="/xl/worksheets/sheet2.xml" ContentType="${contentType}.worksheet+xml"/>
    </Types>`,
    "_rels/.rels": relationships([["officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": `<workbook xmlns="${spreadsheet}" xmlns:r="${officeRelationships}">
      <bookViews><workbookView/></bookViews>
      <sheets><sheet name="Daily report" sheetId="1" r:id="rId1"/>
        <sheet name="By hour" sheetId="2" r:id="rId2"/></sheets>
    </workbook>`,
    "xl/_rels/workbook.xml.rels": relationships([
      ["worksheet", "worksheets/sheet1.xml"], ["worksheet", "worksheets/sheet2.xml"], ["styles", "styles.xml"],
    ]),
    "xl/styles.xml": stylesXml(),
    "xl/worksheets/sheet1.xml": sheets[0],
    "xl/worksheets/sheet2.xml": sheets[1],
  };
  return zipFiles(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, declaration + content])));
}
