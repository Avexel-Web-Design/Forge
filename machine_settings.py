"""Team-wide settings for flat-sheet jobs. All lengths are inches."""
import json
import os
from contextlib import closing

from flask import jsonify, request
import onshape_budget
from baywatch import MACHINE

DEFAULTS = {
    'wasteboard': MACHINE['machining']['z_reference']['sacrifice_board_depth'],
    'detail_slot': 1, 'main_slot': 2, 'drill_slot': 3,
    'detail_step': .05, 'main_step': .1, 'drill_step': .05,
}
SLOTS = ('detail_slot', 'main_slot', 'drill_slot')


def validate(values):
    if not isinstance(values, dict) or values.keys() != DEFAULTS.keys():
        raise ValueError('Supply every machine setting.')
    for key, value in values.items():
        if key in SLOTS:
            if type(value) is not int or not 1 <= value <= 99:
                raise ValueError('Tool numbers must be whole numbers from 1 to 99.')
        else:
            low, high = (0, .02) if key == 'wasteboard' else (.001, DEFAULTS[key])
            if type(value) not in (int, float) or not low <= value <= high or round(value, 4) != value:
                raise ValueError(f'{key.replace("_", " ")} must be {low} to {high} in, up to four decimals.')
    if len({values[key] for key in SLOTS}) != 3:
        raise ValueError('Each tool needs a different tool number.')
    return values


def settings(update=None):
    if onshape_budget.REMOTE:
        data = onshape_budget.remote('PUT' if update else 'GET', 'machine', json.dumps(update) if update else None)
        record = json.loads(data)
    else:
        if os.getenv('BAYWATCH_HOSTED') == '1':
            raise RuntimeError('Team settings storage unavailable')
        with closing(onshape_budget.connect()) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY, data TEXT)')
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT data FROM machine WHERE id=1').fetchone()
            record = json.loads(row[0]) if row else {'revision': 0}
            if update:
                if update['revision'] != record['revision']:
                    raise ValueError('Settings changed. Reopen settings and try again.')
                record = dict(update, revision=record['revision'] + 1)
                db.execute('INSERT OR REPLACE INTO machine VALUES (1,?)', (json.dumps(record),))
    if record.get('conflict'):
        raise ValueError('Settings changed. Reopen settings and try again.')
    return {'revision': record['revision'], 'values': validate(record.get('values', DEFAULTS))}


def machine_api():
    editable = os.getenv('BAYWATCH_HOSTED') != '1' or request.headers.get('X-Cam-Staff') == '1'
    try:
        update = None
        if request.method == 'PUT':
            if not editable:
                return jsonify(error='Team staff access required.'), 403
            data = request.get_json()
            if not isinstance(data, dict) or type(data.get('revision')) is not int:
                raise ValueError('Missing settings revision.')
            update = dict(revision=data['revision'], values=validate(data.get('values')),
                          actor=request.headers.get('X-Cam-Account', 'local'))
        return jsonify(**settings(update), editable=editable), 200, {'Cache-Control': 'no-store'}
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
