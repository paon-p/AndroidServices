import argparse
from collections import Counter, defaultdict
from copy import copy
import json
from math import ceil
import os
from pathlib import Path
import posixpath
import re
from shutil import copyfileobj
import subprocess
import sys
from tempfile import NamedTemporaryFile
from time import monotonic
from xml.dom import Node, minidom
from xml.etree import ElementTree as ET
from xml.parsers.expat import ExpatError, ParserCreate
from zipfile import ZipFile, BadZipFile


ROOT = Path(__file__).resolve().parent
EXCEL_ESCAPE = re.compile(r"_x([0-9a-fA-F]{4})_")
TAG = re.compile(r"</?[a-zA-Z][^<>\r\n]*>")
PLACEHOLDER = re.compile(
    r"\{[\w.-]+(?:[,:][^{}\r\n]+)?\}|\$\{[^{}\r\n]+\}|"
    r"%(?:\d+\$)?[-+#0]*\d*(?:\.\d+)?[hlLzjt]*[diuoxXfFeEgGaAcspn%]|\\[nrt]"
)
CELL = re.compile(r"([A-Z]{1,3})([1-9]\d*)")
XML_ENCODING = re.compile(rb"""(?:\xef\xbb\xbf)?<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)""",
                          re.IGNORECASE)
XML_START_TAG = re.compile(rb"""<(?:[^>"']|"[^"]*"|'[^']*')*>""")
XML_ATTRIBUTE = re.compile(rb"""\s+([^\s=<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')""")
TRANSLATION_BLUE = "FFDDEBF7"
WORKBOOK_RELATIONSHIPS = "xl/_rels/workbook.xml.rels"
CONTENT_TYPES = "[Content_Types].xml"
DEFAULT_STYLES = """<styleSheet xmlns="{namespace}">
  <fonts count="1"><font/></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>"""


def column_number(column):
    result = 0
    for char in column:
        result = result * 26 + ord(char) - ord("A") + 1
    return result


def column_argument(value):
    column = value.upper()
    if not re.fullmatch(r"[A-Z]{1,3}", column) or column_number(column) > 16384:
        raise argparse.ArgumentTypeError(f"无效的 Excel 列：{value}")
    return column


def target_argument(value):
    column, separator, language = value.partition("=")
    if not separator or not language:
        raise argparse.ArgumentTypeError("目标列格式为 C=en")
    return column_argument(column), language


def arguments():
    parser = argparse.ArgumentParser(description="使用本地 Hy-MT2 翻译 Excel 工作表。")
    parser.add_argument("file", type=Path, help="源 .xlsx 文件")
    parser.add_argument("--list-sheets", action="store_true", help="以 JSON 列出数据工作表")
    parser.add_argument("--sheet", help="工作表名称")
    parser.add_argument("--source", type=column_argument, default="A", help="源列，默认 A")
    parser.add_argument("--target", type=target_argument, action="append",
                        help="目标列和语言，例如 C=en，可重复指定")
    parser.add_argument("--start-row", type=int, default=2, help="起始行（含），默认 2")
    parser.add_argument("--end-row", type=int, default=1048576, help="结束行（含），默认表尾")
    parser.add_argument("--overwrite", action="store_true", help="覆盖所有目标列中的现有文本")
    parser.add_argument("--overwrite-column", type=column_argument, default=[], action="append",
                        help="仅覆盖指定目标列中的现有文本，可重复指定")
    parser.add_argument("--output", type=Path, help="输出 .xlsx，默认原文件名加 .translated")
    parser.add_argument("--dry-run", action="store_true", help="统计待翻译单元格，不运行模型或写文件")
    parser.add_argument("--gpu", action="store_true", help="使用 Vulkan GPU 翻译")
    parser.add_argument("--stop-file", type=Path, help=argparse.SUPPRESS)
    options = parser.parse_args()
    options.file = options.file.resolve()
    if options.file.suffix.lower() != ".xlsx":
        parser.error("源文件须为 .xlsx。")
    if options.list_sheets:
        return options
    if not options.sheet or not options.target:
        parser.error("请指定 --sheet 和至少一个 --target。")
    targets = dict(options.target)
    if len(targets) != len(options.target) or options.source in targets:
        parser.error("目标列不能重复，也不能与源列相同。")
    if set(options.overwrite_column) - targets.keys():
        parser.error("--overwrite-column 必须是已指定的目标列。")
    if not 1 <= options.start_row <= options.end_row <= 1048576:
        parser.error("行范围必须满足 1 ≤ 起始行 ≤ 结束行 ≤ 1048576。")
    options.target = targets
    options.output = (options.output or options.file.with_suffix(".translated.xlsx")).resolve()
    if options.output.suffix.lower() != ".xlsx":
        parser.error("输出文件须为 .xlsx。")
    if options.file == options.output:
        parser.error("输出路径必须与源文件不同。")
    if not options.dry_run and (options.output.exists() or not options.output.parent.is_dir()):
        parser.error("输出文件必须不存在，且所在目录必须存在。")
    return options


def workbook_sheets(archive):
    workbook_path = "xl/workbook.xml"
    workbook = ET.fromstring(archive.read(workbook_path))
    relations = ET.fromstring(archive.read(WORKBOOK_RELATIONSHIPS))
    parts = {}
    related = {}
    for relation in relations:
        if relation.get("TargetMode") == "External":
            continue
        target = relation.attrib["Target"]
        part = target.lstrip("/") if target.startswith("/") else posixpath.normpath(
            posixpath.join("xl", target)
        )
        kind = relation.attrib["Type"].rsplit("/", 1)[-1]
        if kind == "worksheet":
            parts[relation.attrib["Id"]] = part
        elif kind in ("sharedStrings", "styles"):
            related[kind] = part
    sheets = {}
    for sheet in workbook.findall("./{*}sheets/{*}sheet"):
        relation_id = next((value for key, value in sheet.attrib.items()
                            if key.endswith("}id")), None)
        if relation_id in parts:
            sheets[sheet.attrib["name"]] = parts[relation_id]
    return sheets, related.get("sharedStrings"), related.get("styles")


def rich_text(element):
    if element is None:
        return ""
    nodes = element.findall("{*}t") + element.findall("{*}r/{*}t")
    return "".join(EXCEL_ESCAPE.sub(lambda match: chr(int(match[1], 16)), node.text or "")
                   for node in nodes)


def cell_text(cell, strings):
    if cell is None:
        return ""
    if cell.find("{*}f") is not None or cell.get("cm") or cell.get("vm"):
        return None
    kind = cell.get("t")
    value = cell.findtext("{*}v", "")
    if kind == "s" and value:
        return strings[int(value)]
    if kind == "inlineStr":
        return rich_text(cell.find("{*}is"))
    if kind == "str":
        return EXCEL_ESCAPE.sub(lambda match: chr(int(match[1], 16)), value)
    return None if value else ""


def range_bounds(reference):
    first, _, last = reference.partition(":")
    start = CELL.fullmatch(first)
    end = CELL.fullmatch(last or first)
    if not start or not end:
        raise ValueError(f"无效的 Excel 区域：{reference}")
    return column_number(start[1]), int(start[2]), column_number(end[1]), int(end[2])


def shared_texts(archive, path, indexes):
    strings = {}
    if not path or not indexes:
        return strings
    with archive.open(path) as stream:
        _, root = next(events := ET.iterparse(stream, events=("start", "end")))
        item_tag = root.tag.removesuffix("sst") + "si"
        index = 0
        for event, item in events:
            if event != "end" or item.tag != item_tag:
                continue
            if index in indexes:
                strings[index] = rich_text(item)
                if len(strings) == len(indexes):
                    break
            index += 1
            root.remove(item)
    return strings


def pending_cells(archive, sheet_path, strings_path, options):
    sheet = ET.fromstring(archive.read(sheet_path))
    merged = [range_bounds(cell.attrib["ref"]) for cell in sheet.findall("./{*}mergeCells/{*}mergeCell")]
    columns = (options.source, *options.target)
    rows = []
    indexes = set()
    for row in sheet.findall("./{*}sheetData/{*}row"):
        number = int(row.attrib["r"])
        if not options.start_row <= number <= options.end_row:
            continue
        addresses = {f"{column}{number}": column for column in columns}
        cells = {addresses[cell.attrib["r"]]: cell for cell in row.findall("{*}c")
                 if cell.attrib["r"] in addresses}
        rows.append((number, cells))
        for cell in cells.values():
            if cell.get("t") == "s" and (value := cell.findtext("{*}v")):
                indexes.add(int(value))
    strings = shared_texts(archive, strings_path, indexes)
    counts = Counter()
    tasks = []
    for number, cells in rows:
        source = cell_text(cells.get(options.source), strings)
        if not source or not source.strip():
            continue
        for column, language in options.target.items():
            current = cell_text(cells.get(column), strings)
            index = column_number(column)
            if current is None or any(left <= index <= right and top <= number <= bottom
                                      for left, top, right, bottom in merged):
                counts["protected"] += 1
            elif current.strip() and not (options.overwrite or column in options.overwrite_column):
                counts["existing"] += 1
            else:
                tasks.append((number, column, source, language))
    return tasks, counts


def elements(parent, name):
    return (child for child in parent.childNodes if child.nodeType == Node.ELEMENT_NODE
            and child.localName == name and child.namespaceURI == parent.namespaceURI)


def make_element(document, parent, name):
    qualified = f"{parent.prefix}:{name}" if parent.prefix else name
    return document.createElementNS(parent.namespaceURI, qualified)


class XmlPrefixRead(Exception):
    pass


def is_utf8_xml(data):
    if b"\0" in data[:4] or data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return False
    declaration = XML_ENCODING.match(data)
    return not declaration or declaration[1].lower() == b"utf-8"


def replace_xml_spans(data, replacements):
    source = memoryview(data)
    chunks = []
    cursor = 0
    for start, end, value in sorted(replacements):
        chunks.extend((source[cursor:start], value))
        cursor = end
    chunks.append(source[cursor:])
    return b"".join(chunks)


def shared_strings_with_count(data, removed):
    if not is_utf8_xml(data):
        with minidom.parseString(data) as document:
            root = document.documentElement
            if not root.hasAttribute("count"):
                return data
            root.setAttribute("count", str(int(root.getAttribute("count")) - removed))
            return document.toxml(encoding="utf-8")

    parser = ParserCreate()
    count_span = None

    def read_root(name, attributes):
        nonlocal count_span
        if "count" in attributes:
            start = parser.CurrentByteIndex
            tag = XML_START_TAG.match(data, start)
            for attribute in XML_ATTRIBUTE.finditer(data, start, tag.end()):
                if attribute[1] == b"count":
                    value = 2 if attribute[2] is not None else 3
                    count_span = (*attribute.span(value), str(int(attributes["count"]) - removed).encode())
                    break
        raise XmlPrefixRead

    parser.StartElementHandler = read_root
    try:
        parser.Parse(data, True)
    except XmlPrefixRead:
        pass
    return replace_xml_spans(data, [count_span]) if count_span else data


def worksheet_fragment(data, selected):
    if len(selected) > 512 or not is_utf8_xml(data):
        return None
    parser = ParserCreate()
    depth = 0
    root_name = None
    data_name = None
    first_row = None
    row_start = None
    dimension_start = None
    dimension_span = None
    spans = {}

    def start_element(name, attributes):
        nonlocal depth, root_name, data_name, first_row, row_start, dimension_start
        depth += 1
        if depth == 1:
            root_name = name
        elif depth == 2:
            local = name.rsplit(":", 1)[-1]
            if local == "sheetData":
                data_name = name
            elif local == "dimension":
                dimension_start = parser.CurrentByteIndex
        elif depth == 3 and data_name and name.rsplit(":", 1)[-1] == "row":
            if first_row is None:
                first_row = parser.CurrentByteIndex
            number = int(attributes["r"])
            if number in selected:
                row_start = (number, parser.CurrentByteIndex)

    def element_end(name):
        end = parser.CurrentByteIndex
        if data.startswith(f"</{name}".encode(), end):
            return data.index(b">", end) + 1
        return end

    def end_element(name):
        nonlocal depth, row_start, dimension_start, dimension_span
        if depth == 3 and row_start is not None:
            number, start = row_start
            spans[number] = (start, element_end(name))
            row_start = None
            if len(spans) == len(selected):
                raise XmlPrefixRead
        elif depth == 2 and dimension_start is not None:
            dimension_span = (dimension_start, element_end(name))
            dimension_start = None
        depth -= 1

    parser.StartElementHandler = start_element
    parser.EndElementHandler = end_element
    try:
        parser.Parse(data, True)
    except XmlPrefixRead:
        prefix = data[:first_row]
        rows = (memoryview(data)[start:end] for start, end in spans.values())
        closing = f"</{data_name}></{root_name}>".encode()
        return b"".join((prefix, *rows, closing)), spans, dimension_span
    return None


class TranslationStyles:
    def __init__(self, document):
        root = document.documentElement
        self.table = next(elements(root, "cellXfs"), None)
        fills = next(elements(root, "fills"), None)
        self.xfs = list(elements(self.table, "xf")) if self.table else []
        if fills is None or not self.xfs:
            raise ValueError("工作簿缺少单元格样式记录，无法添加蓝色底色。")
        self.changed = False
        self.derived = {}
        self.indexes = {}
        for index, style in enumerate(self.xfs):
            self.indexes.setdefault(style.toxml(), index)
        existing = list(elements(fills, "fill"))
        for index, fill in enumerate(existing):
            pattern = next(elements(fill, "patternFill"), None)
            if pattern is not None and pattern.getAttribute("patternType") == "solid":
                color = next(elements(pattern, "fgColor"), None)
                if (color is not None and color.getAttribute("rgb").upper() == TRANSLATION_BLUE
                        and color.getAttribute("tint") in ("", "0")):
                    self.fill_index = index
                    break
        else:
            self.fill_index = len(existing)
            fill = make_element(document, fills, "fill")
            pattern = make_element(document, fill, "patternFill")
            pattern.setAttribute("patternType", "solid")
            color = make_element(document, pattern, "fgColor")
            color.setAttribute("rgb", TRANSLATION_BLUE)
            pattern.appendChild(color)
            fill.appendChild(pattern)
            fills.appendChild(fill)
            fills.setAttribute("count", str(len(existing) + 1))
            self.changed = True

    def highlighted(self, index):
        if index in self.derived:
            return self.derived[index]
        style = self.xfs[index].cloneNode(deep=True)
        style.setAttribute("fillId", str(self.fill_index))
        style.setAttribute("applyFill", "1")
        key = style.toxml()
        if key not in self.indexes:
            self.indexes[key] = len(self.xfs)
            self.xfs.append(style)
            self.table.appendChild(style)
            self.table.setAttribute("count", str(len(self.xfs)))
            self.changed = True
        self.derived[index] = self.indexes[key]
        return self.derived[index]


def update_rows(document, by_row, styles):
    replaced_shared = 0
    sheet = document.documentElement
    sheet_data = next(elements(sheet, "sheetData"))
    column_styles = [
        (int(column.getAttribute("min")), int(column.getAttribute("max")),
         int(column.getAttribute("style")))
        for cols in elements(sheet, "cols") for column in elements(cols, "col")
        if column.hasAttribute("style")
    ]
    dimension = next(elements(sheet, "dimension"), None)
    bounds = range_bounds(dimension.getAttribute("ref")) if dimension else None
    for row in elements(sheet_data, "row"):
        number = int(row.getAttribute("r"))
        if number not in by_row:
            continue
        cells = {column_number(CELL.fullmatch(cell.getAttribute("r"))[1]): cell
                 for cell in elements(row, "c")}
        row_style = row.getAttribute("s") if row.getAttribute("customFormat") in ("1", "true") else ""
        for column, text in by_row[number].items():
            index = column_number(column)
            cell = cells.get(index)
            if cell is None:
                cell = make_element(document, row, "c")
                cell.setAttribute("r", f"{column}{number}")
                successor = min((other for other in cells if other > index), default=None)
                extension = next(elements(row, "extLst"), None)
                row.insertBefore(cell, cells[successor] if successor is not None else extension)
                cells[index] = cell
                if row.hasAttribute("spans"):
                    row.removeAttribute("spans")
                if bounds and not (bounds[0] <= index <= bounds[2]
                                   and bounds[1] <= number <= bounds[3]):
                    sheet.removeChild(dimension)
                    bounds = None
            if cell.getAttribute("t") == "s" and next(elements(cell, "v"), None):
                replaced_shared += 1
            for name in ("v", "is"):
                for previous in list(elements(cell, name)):
                    cell.removeChild(previous)
            base_style = cell.getAttribute("s") or row_style
            if not base_style:
                base_style = next((style for left, right, style in column_styles
                                   if left <= index <= right), 0)
            cell.setAttribute("s", str(styles.highlighted(int(base_style))))
            cell.setAttribute("t", "inlineStr")
            inline = make_element(document, cell, "is")
            value = make_element(document, inline, "t")
            value.setAttribute("xml:space", "preserve")
            text = EXCEL_ESCAPE.sub(lambda match: "_x005F_" + match[0][1:], text)
            value.appendChild(document.createTextNode(text.replace("\r", "_x000D_")))
            inline.appendChild(value)
            cell.insertBefore(inline, next(elements(cell, "extLst"), None))
    return replaced_shared


def translated_sheet(data, changes, styles):
    by_row = defaultdict(dict)
    for (number, column), text in changes.items():
        by_row[number][column] = text
    fragment = worksheet_fragment(data, by_row)
    if fragment is None:
        with minidom.parseString(data) as document:
            replaced_shared = update_rows(document, by_row, styles)
            return document.toxml(encoding="utf-8"), replaced_shared
    selected_rows, spans, dimension_span = fragment
    with minidom.parseString(selected_rows) as document:
        replaced_shared = update_rows(document, by_row, styles)
        sheet = document.documentElement
        sheet_data = next(elements(sheet, "sheetData"))
        replacements = [(*spans[int(row.getAttribute("r"))], row.toxml(encoding="utf-8"))
                        for row in elements(sheet_data, "row")]
        if dimension_span and next(elements(sheet, "dimension"), None) is None:
            replacements.append((*dimension_span, b""))
        return replace_xml_spans(data, replacements), replaced_shared


def register_styles(archive, patched):
    path = "xl/styles.xml"
    suffix = 1
    while path in archive.namelist():
        path = f"xl/styles{suffix}.xml"
        suffix += 1
    with minidom.parseString(archive.read(WORKBOOK_RELATIONSHIPS)) as document:
        root = document.documentElement
        relations = list(elements(root, "Relationship"))
        ids = {item.getAttribute("Id") for item in relations}
        worksheet = next(item for item in relations if item.getAttribute("Type").endswith("/worksheet"))
        index = 1
        while f"rId{index}" in ids:
            index += 1
        relation = make_element(document, root, "Relationship")
        relation.setAttribute("Id", f"rId{index}")
        relation.setAttribute("Target", path.removeprefix("xl/"))
        relation.setAttribute("Type", worksheet.getAttribute("Type").removesuffix("worksheet") + "styles")
        root.appendChild(relation)
        patched[WORKBOOK_RELATIONSHIPS] = document.toxml(encoding="utf-8")
    with minidom.parseString(archive.read(CONTENT_TYPES)) as document:
        root = document.documentElement
        override = make_element(document, root, "Override")
        override.setAttribute("PartName", f"/{path}")
        override.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml")
        root.appendChild(override)
        patched[CONTENT_TYPES] = document.toxml(encoding="utf-8")
    return path


def save_workbook(archive, sheet_path, strings_path, styles_path, changes, output):
    patched = {}
    added_styles = not styles_path
    if added_styles:
        styles_path = register_styles(archive, patched)
        namespace = ET.fromstring(archive.read("xl/workbook.xml")).tag[1:].split("}", 1)[0]
        styles_data = DEFAULT_STYLES.format(namespace=namespace)
    else:
        styles_data = archive.read(styles_path)
    with minidom.parseString(styles_data) as document:
        styles = TranslationStyles(document)
        patched[sheet_path], replaced_shared = translated_sheet(archive.read(sheet_path), changes, styles)
        if styles.changed:
            styles_data = document.toxml(encoding="utf-8")
            if not added_styles:
                patched[styles_path] = styles_data
    if strings_path and replaced_shared:
        original = archive.read(strings_path)
        updated = shared_strings_with_count(original, replaced_shared)
        if updated is not original:
            patched[strings_path] = updated
    with NamedTemporaryFile(dir=output.parent, suffix=".xlsx", delete=False) as temporary:
        temp_path = Path(temporary.name)
    try:
        with ZipFile(temp_path, "w") as result:
            result.comment = archive.comment
            for member in archive.infolist():
                if member.filename in patched:
                    result.writestr(copy(member), patched[member.filename])
                else:
                    with archive.open(member) as source, result.open(copy(member), "w") as destination:
                        copyfileobj(source, destination)
            if added_styles:
                result.writestr(styles_path, styles_data)
        temp_path.rename(output)
    finally:
        temp_path.unlink(missing_ok=True)


def worker_response(worker):
    line = worker.stdout.readline()
    if not line:
        raise ValueError("本地翻译进程已退出，请检查运行包。")
    return json.loads(line)


def translate(worker, source, language):
    worker.stdin.write(json.dumps({"text": source, "target": language}) + "\n")
    worker.stdin.flush()
    return worker_response(worker)


def usable_translation(source, text):
    return (0 < len(text.encode("utf-16-le")) <= 65534
            and not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]", text)
            and TAG.findall(source) == TAG.findall(text)
            and Counter(PLACEHOLDER.findall(source)) == Counter(PLACEHOLDER.findall(text)))


def format_duration(seconds):
    minutes, seconds = divmod(ceil(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours} 小时 {minutes:02d} 分 {seconds:02d} 秒"
    if minutes:
        return f"{minutes} 分 {seconds:02d} 秒"
    return f"{seconds} 秒"


def run(options):
    started = monotonic()
    node = ROOT / "runtime" / "node" / "node.exe"
    changes = {}
    failures = 0
    interrupted = False
    with ZipFile(options.file) as archive:
        sheets, strings_path, styles_path = workbook_sheets(archive)
        if options.list_sheets:
            print(json.dumps(list(sheets), ensure_ascii=False))
            return 0
        if options.sheet not in sheets:
            raise ValueError("找不到工作表。可用名称：" + "、".join(sheets))
        sheet_path = sheets[options.sheet]
        command = [node, ROOT / "excel-worker.mjs"]
        if options.gpu and not options.dry_run:
            command.append("--gpu")
        with subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, encoding="utf-8", creationflags=subprocess.CREATE_NEW_PROCESS_GROUP
        ) as worker:
            try:
                ready = worker_response(worker)
                if "error" in ready:
                    raise ValueError(ready["error"])
                supported = ready["languages"]
                invalid = set(options.target.values()) - set(supported)
                if invalid:
                    raise ValueError(f"不支持的语言：{'、'.join(sorted(invalid))}。可用：{'、'.join(supported)}")
                tasks, skipped = pending_cells(archive, sheet_path, strings_path, options)
                planned = Counter(column for _, column, _, _ in tasks)
                for column, language in options.target.items():
                    print(f"{options.source} → {column} ({language})：{planned[column]} 格", flush=True)
                print(f"合计 {len(tasks)} 格，跳过现有文本 {skipped['existing']} 格、"
                      f"受保护单元格 {skipped['protected']} 格。", flush=True)
                if options.dry_run or not tasks:
                    print(f"统计耗时 {format_duration(monotonic() - started)}。", flush=True)
                    return 0
                device = f"GPU（{ready['gpu']}）" if ready.get("gpu") else "CPU"
                print(f"推理设备：{device}", flush=True)
                cache = {}
                unique_requests = len({(source, language) for _, _, source, language in tasks})
                first_request_time = 0
                warm_request_time = 0
                for index, (row, column, source, language) in enumerate(tasks, 1):
                    if options.stop_file and options.stop_file.exists():
                        raise KeyboardInterrupt
                    key = (source, language)
                    if key not in cache:
                        request_started = monotonic()
                        try:
                            result = translate(worker, source, language)
                        except (OSError, ValueError) as error:
                            result = {"error": str(error)}
                        if "error" in result:
                            print(f"{column}{row}：{result['error']}，已停止。", file=sys.stderr)
                            failures += 1
                            break
                        cache[key] = result["text"]
                        request_time = monotonic() - request_started
                        if len(cache) == 1:
                            first_request_time = request_time
                        else:
                            warm_request_time += request_time
                    text = cache[key]
                    if usable_translation(source, text):
                        changes[(row, column)] = text
                    else:
                        print(f"{column}{row}：译文未通过标签、占位符或长度校验，已跳过。", file=sys.stderr)
                        failures += 1
                    if index == 1 or index % 25 == 0 or index == len(tasks):
                        average = warm_request_time / (len(cache) - 1) if len(cache) > 1 else first_request_time
                        remaining = (unique_requests - len(cache)) * average
                        print(f"进度 {index}/{len(tasks)}，可写入 {len(changes)} 格，"
                              f"已耗时 {format_duration(monotonic() - started)}，"
                              f"预计剩余翻译时间 {format_duration(remaining)}。", flush=True)
            except KeyboardInterrupt:
                interrupted = True
                print("已取消，正在保存已完成的译文。", file=sys.stderr)
            finally:
                try:
                    worker.stdin.close()
                except BrokenPipeError:
                    pass
        if changes:
            print(f"正在保存 Excel，已耗时 {format_duration(monotonic() - started)}。", flush=True)
            save_started = monotonic()
            save_workbook(archive, sheet_path, strings_path, styles_path, changes, options.output)
            print(f"已写入 {len(changes)} 格，保存耗时 {format_duration(monotonic() - save_started)}："
                  f"{options.output}", flush=True)
        print(f"总耗时 {format_duration(monotonic() - started)}。", flush=True)
    return 130 if interrupted else int(bool(failures))


if __name__ == "__main__":
    try:
        sys.exit(run(arguments()))
    except (OSError, ValueError, KeyError, BadZipFile, ET.ParseError, ExpatError) as error:
        sys.exit(f"错误：{error}")
    except KeyboardInterrupt:
        sys.exit(130)
