"""Local classroom cache for immutable Onshape geometry only."""
import hashlib
import requests
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path

from requests import Response

ROOT = Path(os.getenv('BAYWATCH_DATA', Path.home() / '.local/share/baywatch-cam'))
LIMIT = 2500
REMOTE = os.getenv('BAYWATCH_BUDGET')


def remote(method, path, data=None):
    response = requests.request(method, REMOTE + '/' + path, data=data, timeout=10)
    if response.status_code == 404 and method == 'GET' and path != 'usage':
        return None
    response.raise_for_status()
    return response.content


def connect():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(ROOT / 'onshape.sqlite', timeout=20)
    db.execute('CREATE TABLE IF NOT EXISTS geometry (key TEXT PRIMARY KEY, payload BLOB)')
    db.execute('CREATE TABLE IF NOT EXISTS usage (year INTEGER PRIMARY KEY, calls INTEGER)')
    return db


def usage():
    if REMOTE:
        return int(remote('GET', 'usage'))
    with closing(connect()) as db:
        row = db.execute('SELECT calls FROM usage WHERE year=?', (date.today().year,)).fetchone()
        return row[0] if row else 0


def request(client, method, endpoint, send, kwargs):
    # A mutable workspace must never serve a previous revision's toolpath.
    snapshot = re.fullmatch(
        r'/(?:partstudios|documents)/d/[\w-]+/[mv]/[\w-]+/e/[\w-]+/(?:bodydetails|exportinternal)',
        endpoint)
    key = json.dumps([client.API_BASE, method, endpoint, kwargs.get('json'), kwargs.get('params')],
                     sort_keys=True) if snapshot else None
    if key:
        client._ensure_valid_token()
        key = hashlib.sha256(key.encode()).hexdigest()
        if REMOTE:
            payload = remote('GET', key)
        else:
            with closing(connect()) as db:
                row = db.execute('SELECT payload FROM geometry WHERE key=?', (key,)).fetchone()
                payload = row[0] if row else None
        if payload:
            hit = Response()
            hit.status_code, hit._content = 200, payload
            return hit
    response = send(method, endpoint, **kwargs)
    if 200 <= response.status_code < 300:
        save = key and response.status_code == 200 and response.content
        if REMOTE:
            remote('POST', 'usage')
            if save:
                remote('PUT', key, response.content)
        else:
            with closing(connect()) as db, db:
                db.execute('INSERT INTO usage VALUES (?,1) ON CONFLICT(year) DO UPDATE SET calls=calls+1',
                           (date.today().year,))
                if save:
                    db.execute('INSERT OR REPLACE INTO geometry VALUES (?,?)', (key, response.content))
    return response
