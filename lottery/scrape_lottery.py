import argparse
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from datetime import date
import json
from pathlib import Path
import re
import sqlite3
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin
from urllib.request import Request, urlopen


DLT_API = "https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry"
CWL_HOME = "https://www.cwl.gov.cn/"
SSQ_API = urljoin(CWL_HOME, "cwl_admin/front/cwlkj/search/kjxx/findDrawNotice")
SSQ_ARCHIVE = "https://datachart.500.com/ssq/history/newinc/history.php"
DEFAULT_DB = Path(__file__).resolve().with_name("lottery.sqlite3")

SCHEMA = """
CREATE TABLE IF NOT EXISTS dlt (
    issue TEXT PRIMARY KEY NOT NULL,
    draw_date TEXT NOT NULL,
    front_1 INTEGER NOT NULL, front_2 INTEGER NOT NULL, front_3 INTEGER NOT NULL,
    front_4 INTEGER NOT NULL, front_5 INTEGER NOT NULL,
    back_1 INTEGER NOT NULL, back_2 INTEGER NOT NULL,
    source_url TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ssq (
    issue TEXT PRIMARY KEY NOT NULL,
    draw_date TEXT NOT NULL,
    red_1 INTEGER NOT NULL, red_2 INTEGER NOT NULL, red_3 INTEGER NOT NULL,
    red_4 INTEGER NOT NULL, red_5 INTEGER NOT NULL, red_6 INTEGER NOT NULL,
    blue INTEGER NOT NULL,
    source_url TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dlt_draw_date ON dlt(draw_date);
CREATE INDEX IF NOT EXISTS ssq_draw_date ON ssq(draw_date);
CREATE TABLE IF NOT EXISTS ssq_prize_rules (
    issue TEXT PRIMARY KEY NOT NULL,
    fortune_prize INTEGER NOT NULL
);
"""


@dataclass(frozen=True)
class Draw:
    issue: str
    draw_date: date
    main: tuple[int, ...]
    special: tuple[int, ...]
    source_url: str
    fortune_prize: bool | None = None

    def database_row(self):
        return (self.issue, self.draw_date.isoformat(), *self.main, *self.special, self.source_url)


def fetch(url, referer):
    request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Referer": referer})
    for attempt in range(3):
        try:
            with urlopen(request, timeout=25) as response:
                return response.read().decode("utf-8-sig")
        except (URLError, TimeoutError) as error:
            if isinstance(error, HTTPError) and error.code < 500 and error.code not in (408, 429):
                raise
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def fetch_dlt():
    draws = []
    page = 1
    while True:
        query = urlencode(dict(gameNo=85, provinceId=0, isVerify=1, pageSize=100, pageNo=page))
        url = f"{DLT_API}?{query}"
        response = json.loads(fetch(url, "https://www.lottery.gov.cn/"))
        if not response.get("success"):
            raise ValueError(f"体彩接口第 {page} 页返回失败")
        data = response["value"]
        if page == 1:
            total, pages = data["total"], data["pages"]
        if data["pageNo"] != page or data["total"] != total or data["pages"] != pages:
            raise ValueError("体彩分页在抓取期间发生变化，请重试")
        for item in data["list"]:
            numbers = tuple(map(int, item["lotteryDrawResult"].split()))
            draws.append(Draw(item["lotteryDrawNum"], date.fromisoformat(item["lotteryDrawTime"]),
                              numbers[:5], numbers[5:], url))
        if page >= pages:
            break
        page += 1
        time.sleep(0.2)
    if len(draws) != total:
        raise ValueError(f"体彩接口报告 {total} 期，实际抓取 {len(draws)} 期")
    return draws


def fetch_ssq_notice(page, page_size):
    query = urlencode(dict(name="ssq", systemType="PC", pageNo=page, pageSize=page_size))
    url = f"{SSQ_API}?{query}"
    data = json.loads(fetch(url, CWL_HOME))
    if data["state"] != 0:
        raise ValueError(f"福彩接口第 {page} 页返回失败")
    return url, data


def ssq_fortune_prize(item):
    if item['code'] < '2026014':
        return False
    grades = {grade['type']: grade for grade in item.get('prizegrades') or []}
    if item.get('fyjMoney') or (grades.get(7) or {}).get('typemoney'):
        return True
    return False if all(kind in grades for kind in range(1, 7)) else None


def fetch_ssq_official():
    draws = []
    page = 1
    while True:
        url, data = fetch_ssq_notice(page, 3000)
        if page == 1:
            total, pages = data["total"], data["pageNum"]
        if data["pageNo"] != page or data["total"] != total or data["pageNum"] != pages:
            raise ValueError("福彩分页在抓取期间发生变化，请重试")
        for item in data["result"]:
            draws.append(Draw(item["code"], date.fromisoformat(item["date"].split("(")[0]),
                              tuple(map(int, item["red"].split(","))), (int(item["blue"]),),
                              urljoin(CWL_HOME, item["detailsLink"] or url), ssq_fortune_prize(item)))
        if page >= pages:
            break
        page += 1
        time.sleep(0.2)
    if not draws or len(draws) != total:
        raise ValueError(f"福彩接口报告 {total} 期，实际抓取 {len(draws)} 期")
    return draws


def fetch_ssq():
    official = fetch_ssq_official()
    first_official = min(draw.issue for draw in official)
    if first_official == "2003001":
        return official

    query = urlencode(dict(start="03001", end=first_official[2:]))
    url = f"{SSQ_ARCHIVE}?{query}"
    html = fetch(url, "https://datachart.500.com/ssq/history/history.shtml")
    table = re.search(r'<tbody\s+id="tdata"\s*>(.*?)</tbody>', html, re.S | re.I)
    if table is None:
        raise ValueError("500 彩票网的双色球历史数据表未找到")
    archive = []
    body = re.sub(r"<!--.*?-->", "", table[1], flags=re.S)
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", body, re.S | re.I):
        cells = re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.S | re.I)
        if len(cells) != 16 or not re.fullmatch(r"\d{5}", cells[0].strip()):
            raise ValueError("500 彩票网的双色球历史数据表格式发生变化")
        issue = "20" + cells[0].strip()
        if issue < first_official:
            archive.append(Draw(issue, date.fromisoformat(cells[-1].strip()),
                                tuple(map(int, cells[1:7])), (int(cells[7]),), url))
    return official + archive


def validate(draws, first_issue, first_date, main_count, main_max, special_count, special_max):
    ordered = sorted(draws, key=lambda draw: draw.issue)
    if not ordered or ordered[0].issue != first_issue or ordered[0].draw_date != first_date:
        raise ValueError(f"缺少首期开奖 {first_issue}（{first_date}）")
    years = defaultdict(list)
    previous_date = date.min
    for draw in ordered:
        if not re.fullmatch(rf"\d{{{len(first_issue)}}}", draw.issue):
            raise ValueError(f"期号格式异常：{draw.issue}")
        year = int(draw.issue[:-3])
        if len(first_issue) == 5:
            year += 2000
        if draw.draw_date <= previous_date or draw.draw_date.year != year:
            raise ValueError(f"{draw.issue} 开奖日期异常：{draw.draw_date}")
        previous_date = draw.draw_date
        years[year].append(int(draw.issue[-3:]))
        for numbers, count, maximum in (
            (draw.main, main_count, main_max), (draw.special, special_count, special_max)
        ):
            if len(numbers) != count or len(set(numbers)) != count or not all(
                1 <= number <= maximum for number in numbers
            ):
                raise ValueError(f"{draw.issue} 开奖号码异常：{numbers}")
    if list(years) != list(range(min(years), max(years) + 1)):
        raise ValueError("开奖历史存在整年缺失")
    for year, issues in years.items():
        if issues != list(range(1, issues[-1] + 1)):
            raise ValueError(f"{year} 年期号有缺失或重复")
    return ordered


def save(db_path, dlt, ssq):
    with closing(sqlite3.connect(db_path)) as connection:
        connection.executescript(SCHEMA)
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            for table, draws, statement in (
                ("dlt", dlt, "INSERT INTO dlt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
                ("ssq", ssq, "INSERT INTO ssq VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
            ):
                existing_latest = connection.execute(f"SELECT MAX(issue) FROM {table}").fetchone()[0]
                if existing_latest and existing_latest > draws[-1].issue:
                    raise ValueError(f"{table} 数据源落后于本地数据库")
                connection.execute(f"DELETE FROM {table}")
                connection.executemany(statement, (draw.database_row() for draw in draws))
            connection.executemany(
                "INSERT OR REPLACE INTO ssq_prize_rules VALUES (?, ?)",
                ((draw.issue, draw.fortune_prize) for draw in ssq if draw.fortune_prize is not None),
            )


def latest_official_issues():
    query = urlencode(dict(gameNo=85, provinceId=0, isVerify=1, pageSize=1, pageNo=1))
    dlt = json.loads(fetch(f"{DLT_API}?{query}", "https://www.lottery.gov.cn/"))
    if not dlt["success"]:
        raise ValueError("体彩最新开奖查询失败")
    _, ssq = fetch_ssq_notice(1, 1)
    return {'dlt': dlt['value']['list'][0]['lotteryDrawNum'], 'ssq': ssq['result'][0]['code']}


def refresh(db_path):
    dlt = validate(fetch_dlt(), "07001", date(2007, 5, 30), 5, 35, 2, 12)
    ssq = validate(fetch_ssq(), "2003001", date(2003, 2, 23), 6, 33, 1, 16)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    save(db_path, dlt, ssq)
    return dlt, ssq


def main():
    parser = argparse.ArgumentParser(description="抓取大乐透和双色球历史开奖号码，写入 SQLite。")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="SQLite 数据库路径")
    args = parser.parse_args()
    try:
        dlt, ssq = refresh(args.db)
    except (OSError, ValueError, KeyError, sqlite3.Error) as error:
        parser.exit(1, f"更新失败：{error}\n")

    for name, draws in (("大乐透", dlt), ("双色球", ssq)):
        first, last = draws[0], draws[-1]
        print(f"{name}：{len(draws)} 期，{first.issue}（{first.draw_date}）至 "
              f"{last.issue}（{last.draw_date}）")
    print(args.db.resolve())


if __name__ == "__main__":
    main()
