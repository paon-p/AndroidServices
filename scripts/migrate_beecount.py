#!/usr/bin/env python3
"""Migrate one verified ezBookkeeping SQLite snapshot through BeeCount Cloud's write API."""
import argparse
from collections import defaultdict
import csv
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import hashlib
import json
import mimetypes
from pathlib import Path
import sqlite3
from urllib.parse import urlsplit

import requests


def digest(data):
    return hashlib.sha256(data).hexdigest()


def cents(value):
    return int((Decimal(str(value)) * 100).quantize(Decimal('1')))


def source_time(row):
    # ezBookkeeping's final three digits are the order within the Unix second.
    zone = timezone(timedelta(minutes=row['timezone_utc_offset']))
    return datetime.fromtimestamp(row['transaction_time'] // 1000, zone).isoformat()


def load_source(root):
    path = root / 'ezbookkeeping.db'
    with sqlite3.connect(f'{path.resolve().as_uri()}?mode=ro', uri=True) as db:
        db.row_factory = sqlite3.Row
        if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('Source integrity check failed')
        if db.execute('SELECT count(*) FROM user WHERE NOT deleted').fetchone()[0] != 1:
            raise ValueError('Expected one live source user')
        def rows(table, order):
            return [dict(r) for r in db.execute(f'SELECT * FROM "{table}" WHERE NOT deleted ORDER BY {order}')]
        accounts = rows('account', 'display_order, account_id')
        categories = rows('transaction_category', 'parent_category_id != 0, display_order, category_id')
        tags = rows('transaction_tag', 'display_order, tag_id')
        transactions = rows('transaction', 'transaction_time, transaction_id')
        pictures = rows('transaction_picture_info', 'created_unix_time, picture_id')
        indices = rows('transaction_tag_index', 'tag_index_id')
        scheduled = rows('transaction_template', 'template_id')
    balances = {a['account_id']: a['balance'] for a in accounts}
    currencies = {a['account_id']: a['currency'] for a in accounts}
    if scheduled or set(currencies.values()) != {'CNY'} or any(a['parent_account_id'] for a in accounts):
        raise ValueError('Scheduled rules, multi-currency or nested accounts require a mapping review')
    transactions_by_id = {r['transaction_id']: r for r in transactions}
    attachments = defaultdict(list)
    files = defaultdict(list)
    for p in (root / 'storage').rglob('*'):
        if p.is_file():
            files[p.name].append(p)
    for p in pictures:
        name = f"{p['picture_id']}.{p['picture_extension']}"
        matches = files[name]
        if len(matches) != 1 or p['transaction_id'] not in transactions_by_id:
            raise ValueError('Missing/ambiguous attachment or missing associated transaction')
        file = matches[0]
        attachments[p['transaction_id']].append({
            'id': str(p['picture_id']), 'path': file, 'sha256': digest(file.read_bytes()),
        })
    tx_tags = defaultdict(list)
    for row in indices:
        tx_tags[row['transaction_id']].append(row['tag_id'])
    transfer_in = set()
    for row in transactions:
        kind, account, amount = row['type'], row['account_id'], row['amount']
        if kind not in (1, 2, 3, 4, 5):
            raise ValueError(f'Unmapped transaction type {kind}')
        if kind == 1:
            raise ValueError('Explicit balance adjustments require a separate mapping review')
        balances[account] -= amount if kind in (2, 5) else -amount
        if kind == 4:
            incoming = transactions_by_id.get(row['related_id'])
            if (not incoming or incoming['type'] != 5
                    or incoming['related_id'] != row['transaction_id']
                    or incoming['account_id'] != row['related_account_id']
                    or incoming['amount'] != row['related_account_amount']
                    or incoming['amount'] != amount
                    or currencies[account] != currencies[incoming['account_id']]
                    or incoming['transaction_time'] // 1000 != row['transaction_time'] // 1000
                    or attachments.get(incoming['transaction_id'])
                    or not set(tx_tags.get(incoming['transaction_id'], [])).issubset(tx_tags.get(row['transaction_id'], []))
                    or incoming['comment'] != row['comment']):
                raise ValueError(f'Transfer {row["transaction_id"]} needs manual mapping')
            transfer_in.add(incoming['transaction_id'])
    if transfer_in != {r['transaction_id'] for r in transactions if r['type'] == 5}:
        raise ValueError('Unpaired incoming transfer')
    return path, accounts, categories, tags, transactions, balances, attachments, tx_tags


class Cloud:
    def __init__(self, origin, credentials, ledger):
        url = urlsplit(origin)
        if url.scheme != 'https' and url.hostname not in ('localhost', '127.0.0.1', '::1'):
            raise ValueError('Use HTTPS or a loopback transport')
        self.origin = origin.rstrip('/') + '/api/v1'
        self.session = requests.Session()
        self.ledger = ledger
        self.prefix = f'/write/ledgers/{ledger}'
        device = 'androidservices-ez-migration'
        token = self.request('POST', '/auth/login', json={
            'email': credentials['email'], 'password': credentials['password'],
            'client_type': 'web', 'device_id': device,
        })['access_token']
        self.session.headers.update(Authorization=f'Bearer {token}', **{'X-Device-ID': device})

    def request(self, method, path, *, key=None, binary=False, **kwargs):
        headers = {'Idempotency-Key': digest(f'{self.ledger}:{key}'.encode())} if key else {}
        response = self.session.request(method, self.origin + path, timeout=(8, 90), headers=headers, **kwargs)
        if not response.ok:
            # API error messages can include private source values.
            raise RuntimeError(f'{method} {path}: HTTP {response.status_code}')
        return response.content if binary else response.json()

    def write(self, path, payload, source):
        return self.request('POST', self.prefix + path, key=source,
                            json={'base_change_id': 0, **payload})

    def snapshot(self):
        response = self.request('GET', f'/sync/full?ledger_id={self.ledger}')
        return json.loads(response['snapshot']['payload']['content'])

    def upload(self, attachment):
        p = attachment['path']
        with p.open('rb') as handle:
            file = self.request('POST', '/attachments/upload', data={'ledger_id': self.ledger},
                                files={'file': (p.name, handle, mimetypes.guess_type(p.name)[0])})
        if file['sha256'] != attachment['sha256']:
            raise ValueError('Attachment changed during upload')
        return {'cloudFileId': file['file_id'], 'sha256': file['sha256'], 'sizeBytes': file['size'],
                'fileName': file['file_name'], 'mimeType': file['mime_type']}


def select_sample(transactions, categories, attachments):
    category_names = {r['category_id']: r['name'] for r in categories}
    sample = [
        next(r for r in transactions if r['type'] == 2 and '退款' not in category_names[r['category_id']] and '退款' not in r['comment']),
        next(r for r in transactions if r['type'] == 2 and '退款' in category_names[r['category_id']]),
        next(r for r in transactions if r['type'] == 3 and r['transaction_id'] in attachments),
        next(r for r in transactions if r['type'] == 3 and r['amount'] == 0),
        next(r for r in transactions if r['type'] == 4),
    ]
    return sorted({r['transaction_id']: r for r in sample}.values(), key=lambda r: r['transaction_time'])


def atomic_json(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)


def migrate(args):
    source, accounts, categories, tags, txs, initial, attachments, tx_tags = load_source(args.source)
    rows = select_sample(txs, categories, attachments) if args.sample else [r for r in txs if r['type'] != 5]
    args.output.mkdir(parents=True, exist_ok=True)
    journal = args.output / 'journal.json'
    # Preserve the exact snapshot and stable batch members across interrupted runs.
    identity = {'source_sha256': digest(source.read_bytes()), 'ledger': args.ledger, 'sample': args.sample}
    state = json.loads(journal.read_text(encoding='utf-8')) if journal.exists() else {'identity': identity, 'batches': {}}
    if state['identity'] != identity:
        raise ValueError('Journal is for a different snapshot/ledger. Reconcile the delta before writing.')
    atomic_json(journal, state)
    cloud = Cloud(args.url, json.loads(args.credentials.read_text(encoding='utf-8-sig')), args.ledger)
    cloud.request('POST', '/write/ledgers', key='ledger',
                  json={'ledger_id': args.ledger, 'ledger_name': args.name, 'currency': 'CNY'})
    account_ids, category_ids, tag_ids = {}, {}, {}
    tag_names = {row['tag_id']: row['name'] for row in tags}
    account_kinds = {1: 'cash', 2: 'bank_card', 4: 'other', 6: 'other'}
    category_kinds = {1: 'income', 2: 'expense', 3: 'transfer'}
    for row in accounts:
        key = row['account_id']
        account_ids[key] = cloud.write('/accounts', {
            'name': row['name'], 'account_type': account_kinds[row['category']], 'currency': row['currency'],
            'initial_balance': initial[key] / 100, 'note': row['comment'], 'hidden': bool(row['hidden']),
        }, f'account:{key}')['entity_id']
    for row in categories:
        key, parent = row['category_id'], row['parent_category_id']
        category_ids[key] = cloud.write('/categories', {
            'name': row['name'], 'kind': category_kinds[row['type']],
            'level': 2 if parent else 1, 'sort_order': row['display_order'],
            'parent_sync_id': category_ids.get(parent),
        }, f'category:{key}')['entity_id']
    for row in tags:
        key = row['tag_id']
        tag_ids[key] = cloud.write('/tags', {'name': row['name']}, f'tag:{key}')['entity_id']

    before = len(cloud.snapshot()['items'])
    target_ids = {}
    for offset in range(0, len(rows), 25):
        group = rows[offset:offset + 25]
        batch_key = digest(','.join(str(r['transaction_id']) for r in group).encode())
        if batch_key not in state['batches']:
            payloads = []
            for row in group:
                key, kind = row['transaction_id'], row['type']
                payload = {
                    'tx_type': {2: 'income', 3: 'expense', 4: 'transfer'}[kind],
                    'amount': row['amount'] / 100, 'currency_code': 'CNY', 'native_amount': row['amount'] / 100,
                    'happened_at': source_time(row), 'note': row['comment'], 'category_id': category_ids[row['category_id']],
                    'category_kind': {2: 'income', 3: 'expense', 4: 'transfer'}[kind],
                    'tag_ids': [tag_ids[tag] for tag in tx_tags[key]],
                    'tags': [tag_names[tag] for tag in tx_tags[key]],
                    'attachments': [cloud.upload(a) for a in attachments[key]],
                }
                if kind == 4:
                    payload.update(from_account_id=account_ids[row['account_id']],
                                   to_account_id=account_ids[row['related_account_id']])
                else:
                    payload['account_id'] = account_ids[row['account_id']]
                payloads.append(payload)
            result = cloud.write('/transactions/batch', {
                'transactions': payloads, 'auto_ai_tag': False,
            }, f'transactions:{batch_key}')
            ids = result['created_sync_ids']
            if len(set(ids)) != len(group):
                raise ValueError('Batch did not return one unique BeeCount ID per source transaction')
            state['batches'][batch_key] = ids
            atomic_json(journal, state)
            print(f'Batch {offset // 25 + 1}/{(len(rows) + 24) // 25} committed', flush=True)
        target_ids.update(zip((r['transaction_id'] for r in group), state['batches'][batch_key], strict=True))

    snapshot = cloud.snapshot()
    result = reconcile(cloud, args.output, rows, txs, accounts, initial, attachments, tx_tags,
                       account_ids, category_ids, tag_ids, target_ids, snapshot, args.sample)
    result['new_transactions'] = len(snapshot['items']) - before
    atomic_json(args.output / 'summary.json', result)
    print(json.dumps(result, ensure_ascii=False))
    if result['differences']:
        raise SystemExit(1)


def write_csv(path, rows):
    if rows:
        with path.open('w', encoding='utf-8-sig', newline='') as handle:
            writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)


def reconcile(cloud, output, rows, source_rows, accounts, initial, attachments, tx_tags,
              account_ids, category_ids, tag_ids, target_ids, snapshot, sample):
    target = {r['syncId']: r for r in snapshot['items']}
    by_source = {r['transaction_id']: r for r in source_rows}
    by_cloud_account = {v: k for k, v in account_ids.items()}
    cloud_accounts = {r['syncId']: r for r in snapshot['accounts']}
    source_totals, target_totals = defaultdict(lambda: [0, 0]), defaultdict(lambda: [0, 0])
    differences, details, receipt_hashes = [], [], {}
    for row in rows:
        key, kind = row['transaction_id'], row['type']
        txid = target_ids[key]
        other = target.get(txid, {})
        found = []
        if not other:
            found.append('missing transaction')
        else:
            checks = {
                'type': other['type'] == {2: 'income', 3: 'expense', 4: 'transfer'}[kind],
                'amount': cents(other['amount']) == row['amount'],
                'currency': other.get('currencyCode') == 'CNY',
                'native amount': cents(other.get('nativeAmount', other['amount'])) == row['amount'],
                'timestamp': datetime.fromisoformat(other['happenedAt']) == datetime.fromisoformat(source_time(row)),
                'note': (other.get('note') or '') == row['comment'],
                'category': other.get('categoryId') == category_ids[row['category_id']],
                'tags': set(other.get('tagIds', [])) == {tag_ids[t] for t in tx_tags[key]},
                'accounts': ((other.get('fromAccountId'), other.get('toAccountId')) ==
                             (account_ids[row['account_id']], account_ids[row['related_account_id']])) if kind == 4
                            else other.get('accountId') == account_ids[row['account_id']],
            }
            found.extend(name for name, ok in checks.items() if not ok)
            actual = []
            for file in other.get('attachments', []):
                file_id = file['cloudFileId']
                if file_id not in receipt_hashes:
                    receipt_hashes[file_id] = digest(cloud.request('GET', f'/attachments/{file_id}', binary=True))
                actual.append(receipt_hashes[file_id])
            if actual != [a['sha256'] for a in attachments[key]]:
                found.append('attachment hash or order')
            dest_legs = (('transfer_out', other.get('fromAccountId')), ('transfer_in', other.get('toAccountId'))) if other['type'] == 'transfer' else ((other['type'], other.get('accountId')),)
            dest_month = datetime.fromisoformat(other['happenedAt']).astimezone(
                timezone(timedelta(minutes=row['timezone_utc_offset']))).strftime('%Y-%m')
            for direction, aid in dest_legs:
                total = target_totals[by_cloud_account.get(aid), other.get('currencyCode'), dest_month, direction]
                total[0] += 1
                total[1] += cents(other['amount'])
        legs = [('transfer_out', row), ('transfer_in', by_source[row['related_id']])] if kind == 4 else [
            ({2: 'income', 3: 'expense'}[kind], row)]
        for direction, leg in legs:
            total = source_totals[leg['account_id'], 'CNY', source_time(leg)[:7], direction]
            total[0] += 1
            total[1] += leg['amount']
        details.append({
            'source_id': str(key), 'paired_source_id': str(row['related_id']) if kind == 4 else '',
            'beecount_id': txid, 'source_type': kind, 'source_account_id': str(row['account_id']),
            'source_category_id': str(row['category_id']), 'source_currency': 'CNY', 'source_amount_cents': row['amount'],
            'source_raw_time': str(row['transaction_time']), 'source_time_with_offset': source_time(row),
            'source_offset_minutes': row['timezone_utc_offset'], 'source_note': row['comment'],
            'source_attachment_ids': json.dumps([a['id'] for a in attachments[key]]),
            'source_attachment_sha256': json.dumps([a['sha256'] for a in attachments[key]]),
            'difference': ', '.join(found),
        })
        if found:
            differences.append(f'{key}: {", ".join(found)}')
    if set(target) != set(target_ids.values()):
        differences.append('Ledger transaction IDs do not match the migration journal')
    monthly, balances = [], []
    directions = {'income': 1, 'expense': -1, 'transfer_in': 1, 'transfer_out': -1}
    months = sorted({key[2] for key in source_totals.keys() | target_totals.keys()})
    for key in source_totals.keys() | target_totals.keys():
        if key[0] not in initial or key[1] != 'CNY':
            differences.append(f'unexpected account or currency in monthly reconciliation: {key}')
    for row in accounts:
        key = row['account_id']
        account = cloud_accounts[account_ids[key]]
        opening = cents(account['initialBalance'])
        source_end, target_end = initial[key], opening
        for month in months:
            audit = dict(account_id=key, currency=row['currency'], month=month,
                         source_opening_cents=source_end, target_opening_cents=target_end)
            for direction, sign in directions.items():
                group = (key, row['currency'], month, direction)
                source = source_totals.get(group, [0, 0])
                target_group = target_totals.get(group, [0, 0])
                audit[f'source_{direction}_count'], audit[f'source_{direction}_cents'] = source
                audit[f'target_{direction}_count'], audit[f'target_{direction}_cents'] = target_group
                source_end += sign * source[1]
                target_end += sign * target_group[1]
                if source != target_group:
                    differences.append(f'monthly reconciliation: {group}')
            audit.update(source_closing_cents=source_end, target_closing_cents=target_end)
            monthly.append(audit)
            if source_end != target_end:
                differences.append(f'account {key}: {month} closing balance mismatch')
        balances.append(dict(account_id=key, account_name=row['name'], currency=row['currency'],
                             source_opening_cents=initial[key], target_opening_cents=opening,
                             source_closing_cents='' if sample else row['balance'], target_closing_cents=target_end))
        if opening != initial[key] or (not sample and target_end != row['balance']):
            differences.append(f'account {key}: balance mismatch')
        if (account.get('name') != row['name'] or account.get('currency') != row['currency']
                or bool(account.get('hidden')) != bool(row['hidden'])):
            differences.append(f'account {key}: name, currency or visibility mismatch')
    write_csv(output / 'transactions.csv', details)
    write_csv(output / 'monthly.csv', monthly)
    write_csv(output / 'balances.csv', balances)
    return {
        'transactions': len(target), 'source_transfer_pairs': sum(r['type'] == 4 for r in rows),
        'accounts': len(accounts), 'categories': len(category_ids), 'tags': len(tag_ids),
        'attachment_links': sum(len(attachments[r['transaction_id']]) for r in rows),
        'distinct_originals_verified': len(receipt_hashes), 'differences': differences,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--credentials', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--url', default='http://127.0.0.1:18869')
    parser.add_argument('--ledger', required=True)
    parser.add_argument('--name', required=True)
    parser.add_argument('--sample', action='store_true')
    migrate(parser.parse_args())
