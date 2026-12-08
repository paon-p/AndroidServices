"""Serve LotteryAnalysis history and fitted marginal rankings without NumPy."""

import argparse
from collections import Counter
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
from itertools import combinations, product
import json
from math import log, log1p
from pathlib import Path
import sqlite3

from scrape_lottery import latest_official_issues, refresh


GAMES = {
    'dlt': ('大乐透', ('前区', '后区'), ((35, 5), (12, 2)), 768),
    'ssq': ('双色球', ('红球', '蓝球'), ((33, 6), (16, 1)), None),
}
TICKETS = 5
WARMUP = 80
RECENT_DRAWS = 100
BEIJING = timezone(timedelta(hours=8))
DRAW_TIMES = {'dlt': time(21, 25), 'ssq': time(21, 15)}
PRIZE_NAMES = ('一', '二', '三', '四', '五', '六', '七', '八', '九')
DLT_PRIZES = {
    (5, 2): 1, (5, 1): 2, (5, 0): 3, (4, 2): 3, (4, 1): 4,
    (4, 0): 5, (3, 2): 5, (3, 1): 6, (2, 2): 6,
    (3, 0): 7, (2, 1): 7, (1, 2): 7, (0, 2): 7,
}
DLT_OLD_PRIZES = {**DLT_PRIZES, (4, 2): 4, (4, 1): 5, (4, 0): 7, (3, 2): 6,
                  (3, 1): 8, (2, 2): 8, (3, 0): 9, (2, 1): 9, (1, 2): 9, (0, 2): 9}
SSQ_PRIZES = {
    (6, 1): 1, (6, 0): 2, (5, 1): 3, (5, 0): 4, (4, 1): 4,
    (4, 0): 5, (3, 1): 5, (2, 1): 6, (1, 1): 6, (0, 1): 6,
}


def format_numbers(numbers):
    return ' '.join(f'{number:02d}' for number in sorted(numbers))


def zone_tickets(draws, maximum, count, window):
    total = Counter(number for draw in draws for number in draw)
    recent_draws = draws[-window:] if window else draws
    recent = Counter(number for draw in recent_draws for number in draw)
    scores = {}
    for number in range(1, maximum + 1):
        pooled = (total[number] + 0.5) / (len(draws) * count + 0.5 * maximum)
        share = (recent[number] + 64 * count * pooled) / ((len(recent_draws) + 64) * count)
        probability = min(max(count * share, 1e-8), 1 - 1e-8)
        scores[number] = log(probability) if count == 1 else log(probability) - log1p(-probability)
    ranked = sorted(scores, key=lambda number: -scores[number])
    candidates = [(sum(scores[number] for number in ticket), ticket)
                  for ticket in combinations(ranked[:count + TICKETS - 1], count)]
    return sorted(candidates, key=lambda candidate: -candidate[0])[:TICKETS]


def draw_zones(game, row):
    divider = 2 + GAMES[game][2][0][1]
    return row[2:divider], row[divider:9]


def prediction(connection, game, rows):
    issue = rows[-1][0]
    saved = connection.execute(
        'SELECT tickets FROM predictions WHERE game = ? AND base_issue = ?', (game, issue)
    ).fetchone()
    if saved:
        return json.loads(saved[0])
    if len(rows) < WARMUP:
        return []
    _, _, zones, window = GAMES[game]
    draws = zip(*(draw_zones(game, row) for row in rows))
    candidates = [zone_tickets(zone_draws, *zone, window) for zone_draws, zone in zip(draws, zones)]
    ranked = sorted(product(*candidates), key=lambda pair: -(pair[0][0] + pair[1][0]))
    tickets = [[ticket for _, ticket in pair] for pair in ranked[:TICKETS]]
    connection.execute('INSERT INTO predictions VALUES (?, ?, ?, ?)',
                       (game, issue, datetime.now(BEIJING).isoformat(), json.dumps(tickets)))
    return tickets


def format_ticket(ticket):
    return ' + '.join(format_numbers(zone) for zone in ticket)


def prediction_lines(game, tickets):
    if not tickets:
        return [f'历史数据少于 {WARMUP} 期，暂无法生成候选。']
    window = GAMES[game][3]
    model = f'最近 {window} 期边际频率模型' if window else '全历史边际频率模型'
    return [f'下一期候选（{model}）',
            *(f'{index}. {format_ticket(ticket)}' for index, ticket in enumerate(tickets, 1))]


def prize_name(game, issue, hits, fortune_prize):
    if game == 'dlt':
        prizes = DLT_PRIZES if issue >= '26014' else DLT_OLD_PRIZES
    else:
        prizes = SSQ_PRIZES
        if issue >= '2026014' and hits == (3, 0):
            if fortune_prize is None:
                return '福运奖待官方确认'
            if fortune_prize:
                return '福运奖'
    rank = prizes.get(hits)
    return f'{PRIZE_NAMES[rank - 1]}等奖' if rank else '未中奖'


def draw_review(connection, game, rows):
    issue, draw_date, *_ = rows[-1]
    numbers = draw_zones(game, rows[-1])
    lines = [f'{GAMES[game][0]} 第{issue}期开奖（{draw_date}）', f'开奖号码 {format_ticket(numbers)}']
    saved = connection.execute(
        'SELECT saved_at, tickets FROM predictions WHERE game = ? AND base_issue = ?',
        (game, rows[-2][0])
    ).fetchone() if len(rows) >= 2 else None
    cutoff = datetime.combine(date.fromisoformat(draw_date), DRAW_TIMES[game], tzinfo=BEIJING)
    if not saved or datetime.fromisoformat(saved[0]) >= cutoff:
        return [*lines, '本期没有开奖前留档的预测，暂无逐注核对。']
    fortune = None
    if game == 'ssq':
        rule = connection.execute('SELECT fortune_prize FROM ssq_prize_rules WHERE issue = ?', (issue,)).fetchone()
        fortune = bool(rule[0]) if rule else None
    lines.append('上期预测逐注核对')
    for index, ticket in enumerate(json.loads(saved[1]), 1):
        hits = tuple(len(set(selected).intersection(drawn)) for selected, drawn in zip(ticket, numbers))
        lines.append(f'{index}. {format_ticket(ticket)}｜中 {hits[0]}+{hits[1]}｜{prize_name(game, issue, hits, fortune)}')
    return lines


def summarize(connection, game, rows, predict):
    name, labels, _, _ = GAMES[game]
    issue, draw_date, *_ = rows[-1]
    lines = [f'{name}｜已入库 {len(rows)} 期，末期 {issue}（{draw_date}）']
    if (datetime.now(BEIJING).date() - date.fromisoformat(draw_date)).days >= 4:
        lines.append('本地数据可能滞后，请先发送「彩票更新」。')
    if predict:
        lines.extend(prediction_lines(game, prediction(connection, game, rows)))
    else:
        draws = tuple(zip(*(draw_zones(game, row) for row in rows)))
        lines.append('最新号码 ' + ' + '.join(format_numbers(zone[-1]) for zone in draws))
        for label, zone in zip(labels, draws):
            recent = zone[-RECENT_DRAWS:]
            counts = Counter(number for draw in recent for number in draw)
            top = sorted(counts.items(), key=lambda entry: (-entry[1], entry[0]))[:5]
            frequencies = '、'.join(f'{number:02d}（{count}次）' for number, count in top)
            lines.append(f'近 {len(recent)} 期{label}频次前五 {frequencies}')
    return '\n'.join(lines)


def refresh_if_new(database):
    local = {}
    if database.is_file():
        with closing(sqlite3.connect(database)) as connection:
            tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if {'dlt', 'ssq', 'ssq_prize_rules'} <= tables:
                local = {game: connection.execute(f'SELECT MAX(issue) FROM {game}').fetchone()[0] or ''
                         for game in GAMES}
    if not local or any(issue > local[game] for game, issue in latest_official_issues().items()):
        refresh(database)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('update', 'analyze', 'predict', 'auto'))
    parser.add_argument('--game', choices=GAMES)
    parser.add_argument('--db', type=Path, required=True)
    args = parser.parse_args()
    if args.action == 'auto':
        refresh_if_new(args.db)
    if args.action == 'update':
        for (name, *_), draws in zip(GAMES.values(), refresh(args.db)):
            last = draws[-1]
            print(f'{name}｜共 {len(draws)} 期，末期 {last.issue}（{last.draw_date}）')
        return
    if not args.db.is_file():
        print('尚未导入开奖数据，请先发送「彩票更新」。')
        return
    games = (args.game,) if args.game else GAMES
    predict = args.action == 'predict'
    writable = predict or args.action == 'auto'
    mode = 'rw' if writable else 'ro'
    with closing(sqlite3.connect(args.db.resolve().as_uri() + f'?mode={mode}', uri=True)) as connection, connection:
        if writable:
            connection.execute('CREATE TABLE IF NOT EXISTS predictions (game TEXT, base_issue TEXT, '
                               'saved_at TEXT NOT NULL, tickets TEXT NOT NULL, PRIMARY KEY(game, base_issue))')
        connection.execute('BEGIN IMMEDIATE' if writable else 'BEGIN')
        rows = [(game, connection.execute(f'SELECT * FROM {game} ORDER BY issue').fetchall())
                for game in games]
        if args.action == 'auto':
            reports = []
            for game, history in rows:
                lines = draw_review(connection, game, history)
                lines.extend(prediction_lines(game, prediction(connection, game, history)))
                lines.append('历史模型生成的号码仅供参考。')
                reports.append(dict(game=game, issue=history[-1][0], content='\n'.join(lines)))
        else:
            results = [summarize(connection, game, history, predict) for game, history in rows if history]
    if args.action == 'auto':
        print(json.dumps(reports, ensure_ascii=False))
        return
    if not results:
        print('尚未导入开奖数据，请先发送「彩票更新」。')
        return
    if predict:
        results.append('开奖具有随机性，历史模型生成的号码仅供参考。')
    print('\n\n'.join(results))


if __name__ == '__main__':
    main()
