"""Team-wide settings for flat-sheet jobs. All lengths are inches."""
import json
import os
from contextlib import closing

from flask import jsonify, request
import onshape_budget
from baywatch import MACHINE, CUTTERS

DEFAULTS = {
    'wasteboard': MACHINE['machining']['z_reference']['sacrifice_board_depth'],
    'detail_slot': 1, 'main_slot': 2, 'drill_slot': 3,
    'drill_peck': 1,  # deeper than any flat stock, so holes drill in one plunge
}
# Former team-wide contour caps, now per material. Saved values still lower the new defaults.
LEGACY_STEPS = {'detail': .05, 'main': .1}
# Former peck limit. Its .05 ceiling was the default, so only a lower saved value was a choice.
LEGACY_PECK = .05
ENDMILL_SCALE = {'detail': CUTTERS['detail']['diameter'] / CUTTERS['main']['diameter'], 'main': 1}
MAX_STEP = 1
SLOTS = ('detail_slot', 'main_slot', 'drill_slot')


# Keep the original flat settings keys so existing team records can be upgraded.
DEFAULTS.update(travel_x=49, travel_y=49)
for tool in CUTTERS:
    DEFAULTS[tool + '_z'] = 0  # zero means unmeasured
for material, preset in MACHINE['materials'].items():
    for tool in CUTTERS:
        prefix = f'{material}_{tool}_'
        DEFAULTS[prefix + 'reviewed'] = 0
        for field in ('spindle_speed', 'plunge_rate', 'feed_rate', 'ramp_feed_rate'):
            if tool != 'drill' or field in ('spindle_speed', 'plunge_rate'):
                DEFAULTS[prefix + field] = preset[field]
        if tool in LEGACY_STEPS:
            step = round(min(preset['max_slotting_depth'] * ENDMILL_SCALE[tool], LEGACY_STEPS[tool]), 4)
            DEFAULTS[prefix + 'contour_step'] = DEFAULTS[prefix + 'pocket_step'] = step


def validate(values):
    if not isinstance(values, dict) or values.keys() != DEFAULTS.keys():
        raise ValueError('Supply every machine setting.')
    for key, value in values.items():
        if key.endswith('_reviewed'):
            if type(value) is not int or value not in (0, 1):
                raise ValueError('Invalid verification flag.')
        elif key.endswith('_spindle_speed'):
            if type(value) is not int or not 1 <= value <= 24000:
                raise ValueError('RPM must be a whole number from 1 to 24000.')
        elif key.endswith('_rate'):
            if type(value) not in (int, float) or not .1 <= value <= 300 or round(value, 2) != value:
                raise ValueError('Feed rates must be 0.1 to 300 inches/min, up to two decimals.')
        elif key in SLOTS:
            if type(value) is not int or not 1 <= value <= 99:
                raise ValueError('Tool numbers must be whole numbers from 1 to 99.')
        else:
            low, high = (0, .02) if key == 'wasteboard' else (.001, DEFAULTS[key])
            if key.endswith(('_contour_step', '_pocket_step')):
                high = MAX_STEP
            if key.endswith('_z'):
                low, high = 0, 5.5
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
    return {'revision': record['revision'], 'values': validate(upgrade(record.get('values', {})))}


def upgrade(saved):
    """Fill new settings from defaults and carry lowered team-wide contour caps into each material."""
    values = dict(DEFAULTS)
    for tool, cap in LEGACY_STEPS.items():
        old = saved.get(tool + '_step')
        if type(old) in (int, float) and old < cap:
            for key in values:
                if key.endswith(f'_{tool}_contour_step') or key.endswith(f'_{tool}_pocket_step'):
                    values[key] = min(values[key], old)
    peck = saved.get('drill_step')
    if type(peck) in (int, float) and peck < LEGACY_PECK:
        values['drill_peck'] = peck
    values.update((k, v) for k, v in saved.items() if k in DEFAULTS)
    return values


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
