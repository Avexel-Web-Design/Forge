"""Local classroom cache for immutable Onshape geometry only."""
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


def connect():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(ROOT / 'onshape.sqlite', timeout=20)
    db.execute('CREATE TABLE IF NOT EXISTS geometry (key TEXT PRIMARY KEY, payload BLOB)')
    db.execute('CREATE TABLE IF NOT EXISTS usage (year INTEGER PRIMARY KEY, calls INTEGER)')
    return db


def usage():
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
    with closing(connect()) as db:
        if key:
            client._ensure_valid_token()
            row = db.execute('SELECT payload FROM geometry WHERE key=?', (key,)).fetchone()
            if row:
                hit = Response()
                hit.status_code, hit._content = 200, row[0]
                return hit
        response = send(method, endpoint, **kwargs)
        if 200 <= response.status_code < 300:
            with db:
                db.execute('INSERT INTO usage VALUES (?,1) ON CONFLICT(year) DO UPDATE SET calls=calls+1',
                           (date.today().year,))
                if key and response.status_code == 200 and response.content:
                    db.execute('INSERT OR REPLACE INTO geometry VALUES (?,?)', (key, response.content))
        return response
