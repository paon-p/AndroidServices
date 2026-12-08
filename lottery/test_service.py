import json
import sqlite3
from contextlib import closing
from unittest import TestCase

from scrape_lottery import SCHEMA, ssq_fortune_prize
from service import draw_review, prediction, prize_name


class LotteryReviewTest(TestCase):
    def test_review_uses_saved_tickets_and_rejects_late_predictions(self):
        with closing(sqlite3.connect(':memory:')) as connection:
            connection.executescript(SCHEMA)
            connection.execute('CREATE TABLE predictions (game, base_issue, saved_at, tickets)')
            tickets = [
                [[1, 2, 3, 4, 5, 6], [1]],
                [[1, 2, 3, 7, 8, 9], [2]],
                [[2, 3, 4, 10, 11, 12], [1]],
                [[7, 8, 9, 10, 11, 12], [2]],
                [[7, 8, 9, 10, 11, 12], [1]],
            ]
            previous = ('2026014', '2026-02-01', 7, 8, 9, 10, 11, 12, 2, '')
            current = ('2026015', '2026-02-03', 1, 2, 3, 4, 5, 6, 1, '')
            connection.execute('INSERT INTO predictions VALUES (?, ?, ?, ?)',
                               ('ssq', previous[0], '2026-02-03T21:14:00+08:00', json.dumps(tickets)))
            connection.execute('INSERT INTO ssq_prize_rules VALUES (?, 1)', (current[0],))
            self.assertEqual(prediction(connection, 'ssq', [previous]), tickets)
            review = draw_review(connection, 'ssq', [previous, current])
            self.assertEqual([line.rsplit('｜', 1)[-1] for line in review[3:]],
                             ['一等奖', '福运奖', '五等奖', '未中奖', '六等奖'])
            connection.execute("UPDATE predictions SET saved_at = '2026-02-03T21:15:00+08:00'")
            self.assertIn('暂无逐注核对', draw_review(connection, 'ssq', [previous, current])[-1])

    def test_prize_rule_changes(self):
        self.assertEqual(prize_name('dlt', '26013', (0, 2), None), '九等奖')
        self.assertEqual(prize_name('dlt', '26014', (0, 2), None), '七等奖')
        self.assertEqual(prize_name('ssq', '2026015', (3, 0), None), '福运奖待官方确认')
        self.assertEqual(prize_name('ssq', '2026015', (3, 0), False), '未中奖')
        self.assertFalse(ssq_fortune_prize({'code': '2026015', 'prizegrades': [
            {'type': rank, 'typemoney': '5' if rank < 7 else ''} for rank in range(1, 8)
        ]}))
        self.assertTrue(ssq_fortune_prize({'code': '2026015', 'fyjMoney': '5'}))
