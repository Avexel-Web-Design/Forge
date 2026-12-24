import io
import json
import re

import ezdxf
import pytest

import machine_settings
import onshape_budget
from frc_cam_gui_app import app, limiter


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(onshape_budget, 'ROOT', tmp_path)
    monkeypatch.setattr(onshape_budget, 'REMOTE', None)
    limiter.reset()
    c = app.test_client()
    with c.session_transaction() as session:
        session['app_verified'] = True
    return c


def coupon():
    doc = ezdxf.new(units=1)
    model = doc.modelspace()
    for x, y, w, h in [(0, 0, 8, 4), (4, 1, 1, 2), (6, 1, 1, 2)]:
        model.add_lwpolyline([(x, y), (x+w, y), (x+w, y+h), (x, y+h)], close=True)
    for x, d in [(1, .201), (2, .201), (3, .5)]:
        model.add_circle((x, 1), d / 2)
    stream = io.StringIO()
    doc.write(stream)
    return io.BytesIO(stream.getvalue().encode()), 'plate.dxf'


def submit(client, operations, rotation=0):
    plan = dict.fromkeys(['h0', 'h1', 'h2', 'p1', 'p2', 'outer'], {'operation': 'skip'})
    plan.update(operations)
    part = dict(file_index=0, operations=plan, rotation=rotation)
    return client.post('/process-job', data={'job': json.dumps(dict(parts=[part], tool_diameter=.25, thickness=.25)),
                                             'file_0': coupon()})


def lowest_z(code):
    return min(float(z) for z in re.findall(r'^G[0123] .*?Z(-?[\d.]+)', code, re.M))


def test_feature_ids_and_z(client):
    geo = client.post('/part-outline', data={'file': coupon()}).json
    assert {f['id'] for f in geo['features']} == {'h0', 'h1', 'h2', 'p1', 'p2', 'outer'}
    res = submit(client, {'h0': dict(operation='drill', depth=.1),
                          'p1': dict(operation='pocket', depth=.0625),
                          'outer': dict(operation='contour', depth=.2)}, rotation=180)
    assert res.status_code == 200, res.json
    code = res.json['gcode']
    assert re.findall(r'^M6 T(\d+)', code, re.M) == ['3', '2']
    drill, rest = code.split('M6 T2')
    pocket, contour = rest.split('(===== PERIMETER', 1)
    assert 'G0 X7.0000 Y3.0000' in drill
    assert 'G0 X6.0000' not in drill
    assert lowest_z(drill) == .15
    assert lowest_z(pocket) == .1875
    assert lowest_z(contour) == .05
    assert 'WITH TABS' not in contour
    xs = [float(x) for x in re.findall(r'^G[123] X([\d.]+)', pocket, re.M)]
    assert xs and min(xs) >= 3 and max(xs) <= 4


@pytest.mark.parametrize('key,op', [('h2', 'contour'), ('h2', 'pocket'), ('p2', 'contour')])
def test_blind_interior(client, key, op):
    res = submit(client, {key: dict(operation=op, depth=.125)})
    assert res.status_code == 200, res.json
    assert lowest_z(res.json['gcode']) == .125
    assert 'PERIMETER' not in res.json['gcode']


@pytest.mark.parametrize('plan', [{}, {'h0': dict(operation='drill', depth=-.1)},
                                  {'h0': dict(operation='drill', depth=.251)},
                                  {'h2': dict(operation='drill')}, {'outer': dict(operation='pocket', tool='drill')},
                                  {'p1': dict(operation='contour', tool='drill')},
                                  {'h1': dict(operation='hole', tool='unknown')},
                                  {'unknown': dict(operation='skip')}])
def test_reject_plan(client, plan):
    assert submit(client, plan).status_code == 400


def test_shared_settings(client):
    record = client.get('/api/machine').json
    values = record['values']
    values.update(wasteboard=.004, drill_slot=7, drill_peck=.02)
    assert client.put('/api/machine', json=record).status_code == 200
    assert client.put('/api/machine', json=record).status_code == 400
    assert app.test_client().get('/api/machine').json['values'] == values
    code = submit(client, {'h1': dict(operation='drill')}).json['gcode']
    assert 'MANUALLY LOAD T7' in code and 'M6' not in code
    assert 'G1 Z0.2300' in code and lowest_z(code) == -.004
    for change in [dict(wasteboard=.5), dict(main_slot=7), dict(plywood_main_pocket_step=0), dict(detail_slot=1.1)]:
        with pytest.raises(ValueError):
            machine_settings.validate(dict(values, **change))


def test_staff_only(client, monkeypatch):
    monkeypatch.setenv('BAYWATCH_HOSTED', '1')
    monkeypatch.setenv('FLASK_SECRET_KEY', 'test')
    monkeypatch.setenv('CAM_ORIGIN_KEY', 'test')
    headers = {'X-Cam-Account': '123', 'X-Cam-Key': 'test'}
    assert client.put('/api/machine', headers=headers, json={}).status_code == 403
    monkeypatch.setattr(onshape_budget, 'REMOTE', 'http://budget.internal')
    monkeypatch.setattr(onshape_budget, 'remote', lambda *args: b'{"revision":0}')
    assert not client.get('/api/machine', headers=headers).json['editable']
    headers['X-Cam-Staff'] = '1'
    assert client.get('/api/machine', headers=headers).json['editable']

@pytest.mark.parametrize('key,xy', [('outer', 'X4.0000 Y2.0000'), ('p1', 'X4.5000 Y2.0000'),
                                    ('h2', 'X3.0000 Y1.0000')])
@pytest.mark.parametrize('tool,number', [('detail', 1), ('main', 2), ('drill', 3)])
def test_tool_sized_hole(client, key, xy, tool, number):
    result = submit(client, {key: dict(operation='hole', tool=tool, depth=.12)})
    assert result.status_code == 200, result.json
    code = result.json['gcode']
    assert 'M6' not in code and f'MANUALLY LOAD T{number} ' in code
    assert 'G0 ' + xy in code
    assert lowest_z(code) == .13
    assert 'G83' not in code and 'PERIMETER' not in code


@pytest.mark.parametrize('op', ['pocket', 'contour'])
@pytest.mark.parametrize('tool,number', [('detail', '1'), ('main', '2')])
def test_mill_choice(client, op, tool, number):
    result = submit(client, {'outer': dict(operation=op, tool=tool, depth=.05)})
    assert result.status_code == 200, result.json
    code = result.json['gcode']
    assert 'M6' not in code and f'MANUALLY LOAD T{number} ' in code
    assert ('PERIMETER' in code) == (op == 'contour')
    assert lowest_z(code) == .2


def test_different_tools_and_order(client):
    result = submit(client, {'h2': dict(operation='pocket', tool='main'),
                             'p2': dict(operation='hole'), 'p1': dict(operation='none'),
                             'outer': dict(operation='contour', tool='detail')})
    code = result.json['gcode']
    assert re.findall(r'^M6 T(\d+)', code, re.M) == ['3', '2', '1']
    assert 'PERIMETER WITH TABS' in code.split('M6 T1')[1]
    assert 'G0 X6.5000 Y2.0000' in code


def stock_job(client, width=18, height=12, x=2, y=3, rotation=0, origin=None):
    part = dict(file_index=0, place_x=x, place_y=y, rotation=rotation)
    job = dict(parts=[part], thickness=.25, tool_diameter=.25,
               stock=dict(custom=True, width=width, height=height))
    if origin is not None:
        job['origin'] = origin
    return client.post('/process-job', data={'job': json.dumps(job), 'file_0': coupon()})


def test_custom_sheet_origin(client):
    response = stock_job(client)
    assert response.status_code == 200, response.json
    assert response.json['stock'] == {'width': 18, 'height': 12}
    assert 'G0 X3.0000 Y4.0000' in response.json['gcode']
    assert stock_job(client, width=10, height=7).status_code == 200


@pytest.mark.parametrize('changes', [dict(width=0), dict(width=50), dict(height=-1),
                                    dict(height=None), dict(width='12'), dict(x=-1),
                                    dict(y=-1), dict(x=11), dict(y=9),
                                    dict(height=7, rotation=90)])
def test_custom_sheet_limits(client, changes):
    assert stock_job(client, **changes).status_code == 400


def test_work_zero_is_independent_of_sheet_coordinates(client):
    response = stock_job(client, origin={'x': 8, 'y': 7})
    assert response.status_code == 200, response.json
    result = response.json
    assert result['origin'] == {'x': 8, 'y': 7}
    assert result['parts'][0]['bbox'] == {'minX': 2, 'minY': 3, 'maxX': 10, 'maxY': 7}
    assert 'G0 X-5.0000 Y-3.0000' in result['gcode']
    assert 'G54 ORIGIN FROM STOCK LOWER LEFT: X8.0000 Y7.0000 IN' in result['gcode']
    assert stock_job(client, x=12, origin={'x': 8, 'y': 7}).status_code == 400


@pytest.mark.parametrize('origin', [{'x': 1}, {'x': 'invalid', 'y': 0}, {'x': 0, 'y': float('nan')}])
def test_reject_invalid_origin(client, origin):
    assert stock_job(client, origin=origin).status_code == 400


def test_rotated_parts_share_one_origin(client):
    job = dict(parts=[dict(file_index=0, place_x=x, place_y=2, rotation=90) for x in (1, 7)],
               thickness=.25, tool_diameter=.25, stock=dict(custom=True, width=12, height=12),
               origin=dict(x=8, y=9))
    response = client.post('/process-job', data={'job': json.dumps(job), 'file_0': coupon()})
    assert response.status_code == 200, response.json
    code = response.json['gcode']
    assert 'G0 X-6.0000 Y0.0000' in code
    assert 'G0 X0.0000 Y0.0000' in code
    assert [p['place_x'] for p in response.json['parts']] == [1, 7]


def update_settings(client, **updates):
    record = client.get('/api/machine').json
    record['values'].update(updates)
    assert client.put('/api/machine', json=record).status_code == 200


def test_manual_cut_checks_and_rates(client):
    plan = {'h0': dict(operation='hole',tool='drill')}
    result = submit(client,plan).json
    assert not result['filename'] and result['preflight']['manual_tool'] == 3
    draft_url = '/download/' + result['draft_token']
    assert b'SIMULATION ONLY' in client.get(draft_url).data
    assert client.get(draft_url, headers={'X-Cam-Transfer':'1'}).status_code == 409
    assert 'M6' not in result['gcode']
    update_settings(client, drill_z=.74, plywood_drill_reviewed=1,
                    plywood_drill_spindle_speed=12345, plywood_drill_plunge_rate=13.5)
    result = submit(client,plan).json
    assert not result['draft_token']
    assert not result['filename'] and 'retract exceeds' in result['preflight']['blocked'][0]
    update_settings(client, drill_z=1)
    result = submit(client,plan).json
    assert result['preflight']['blocked'] == []
    nc = client.get('/download/'+result['filename']).data.decode()
    assert 'MANUALLY LOAD T3' in nc and 'M6' not in nc
    assert 'S12345 M3' in nc and 'F13.5' in nc
    assert 'SIMULATION ONLY' not in nc
    update_settings(client, drill_z=0)
    assert client.get('/download/'+result['filename']).status_code == 409


def test_group_speeds_with_tool_change(client):
    plan = {'h0':dict(operation='hole',tool='drill'), 'h2':dict(operation='pocket',tool='main')}
    update_settings(client, main_z=1, drill_z=1, plywood_main_reviewed=1, plywood_drill_reviewed=1,
                    plywood_main_spindle_speed=15555, plywood_main_feed_rate=47.5,
                    plywood_main_ramp_feed_rate=19.5, plywood_drill_spindle_speed=12345)
    result = submit(client,plan).json
    assert result['filename'], result['preflight']
    drill, main = result['gcode'].split('M6 T2')
    assert 'S15555 M3' in main and 'F47.5' in main and 'F19.5' in main
    assert 'S12345 M3' in drill


def test_material_pass_depths(client):
    def levels(code, label):
        return [float(z) for z in re.findall(r'Multi-pass ' + label + r': (\d+)', code)]
    plan = {'p1': dict(operation='pocket', tool='main'), 'outer': dict(operation='contour', tool='main')}
    update_settings(client, plywood_main_contour_step=.13, plywood_main_pocket_step=.06)
    code = submit(client, plan).json['gcode']
    assert levels(code, 'pocket') == [5] and levels(code, 'perimeter') == [2]
    update_settings(client, plywood_main_pocket_step=1)
    assert levels(submit(client, plan).json['gcode'], 'pocket') == []


def drill_moves(code):
    return re.findall(r'^(G[01]) Z(-?[\d.]+)', code.split('G0 X1.0000 Y1.0000')[1].split('(=====')[0], re.M)


@pytest.mark.parametrize('material', ['plywood', 'aluminum_6061'])
def test_drill_goes_through_in_one_plunge_unless_pecking_is_set(client, material):
    plan = dict.fromkeys(['h1', 'h2', 'p1', 'p2', 'outer'], {'operation': 'skip'})
    plan['h0'] = dict(operation='hole', tool='drill')
    job = dict(parts=[dict(file_index=0, operations=plan)], tool_diameter=.25, thickness=.25, material=material)

    def code():
        return client.post('/process-job', data={'job': json.dumps(job), 'file_0': coupon()}).json['gcode']
    assert drill_moves(code()) == [('G1', '-0.0080'), ('G0', '0.7500')]
    update_settings(client, drill_peck=.15)
    # Pecks clear the hole, then rapid back to just above the last depth.
    assert drill_moves(code()) == [('G1', '0.1000'), ('G0', '0.7500'), ('G0', '0.1200'),
                                   ('G1', '-0.0080'), ('G0', '0.7500')]


def test_only_a_lowered_peck_limit_carries_over():
    assert machine_settings.upgrade({'drill_step': .05})['drill_peck'] == 1
    assert machine_settings.upgrade({'drill_step': .02})['drill_peck'] == .02


def test_team_wide_contour_cap_carries_into_materials():
    values = machine_settings.upgrade({'main_step': .03, 'detail_step': .05, 'wasteboard': .01})
    assert 'main_step' not in values and values['wasteboard'] == .01
    assert values['plywood_main_contour_step'] == values['srpp_main_pocket_step'] == .03
    assert values['plywood_detail_contour_step'] == .05


def test_cutter_sweep_exceeds_bed(client):
    update_settings(client,travel_x=8,main_z=1,plywood_main_reviewed=1)
    result = submit(client,{'outer':dict(operation='contour',tool='main')}).json
    assert not result['filename']
    assert 'XY travel' in result['preflight']['blocked'][0]
    assert all(m >= .249 for m in result['preflight']['margins'])


@pytest.mark.parametrize('key,value',[('plywood_drill_spindle_speed',0),('srpp_main_feed_rate',-2),
    ('aluminum_6061_main_ramp_feed_rate',float('nan')),('main_z',6),('plywood_main_reviewed',2)])
def test_reject_bad_cut_settings(key,value):
    with pytest.raises(ValueError):
        machine_settings.validate({**machine_settings.DEFAULTS,key:value})


def test_motion_limits_include_full_arc_and_work_offset():
    from types import SimpleNamespace
    from baywatch import preflight
    pp = SimpleNamespace(material_key='plywood', material_top=.25, work_origin=(1,1),
                         used_tools={'main':2}, machine_settings=dict(machine_settings.DEFAULTS,
                         main_z=1, plywood_main_reviewed=1, travel_y=2))
    checks = preflight(pp, 'G0 Z0.75\nG0 X1 Y0\nG3 X1 Y0 I-1 J0 Z0.1',2,2)
    assert checks['margins'] == [.125]*4
    assert 'XY travel' in checks['blocked'][0]
    assert 'wasteboard' in preflight(pp, 'G1 Z-0.01',2,2)['blocked'][0]
    assert 'Rapid XY' in preflight(pp, 'G1 Z0.2\nG0 X0.5',2,2)['blocked'][0]


def stepped_part():
    """0.5" plate: a pocket floored at Z0.3 with a through hole in its floor, and a
    counterbore stepping Z0.3 then Z0.15, as the 2.5D Onshape export lays them out."""
    def rect(x, y, w, h):
        return [(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]
    doc = ezdxf.new(units=1)
    model = doc.modelspace()
    plate, pocket, hole = rect(0, 0, 6, 4), rect(1, 1, 2, 2), rect(1.6, 1.6, .8, .8)
    bore, step = rect(4, 1, 1.5, 1.5), rect(4.4, 1.4, .7, .7)
    for layer, outer, inner in [('Z_0p500', plate, [pocket, bore]), ('Z_0p300', pocket, [hole]),
                                ('Z_0p300', bore, [step]), ('Z_0p150', step, []),
                                ('Z_0p000', plate, [hole])]:
        if layer not in doc.layers:
            doc.layers.add(layer)
        fill = model.add_hatch(dxfattribs={'layer': layer})
        fill.paths.add_polyline_path(outer, is_closed=True)
        for ring in inner:
            fill.paths.add_polyline_path(ring, is_closed=True, flags=0)
    stream = io.StringIO()
    doc.write(stream)
    return io.BytesIO(stream.getvalue().encode()), 'stepped.dxf'


def test_from_cad_steps_each_region_to_recognized_floors(client):
    geo = client.post('/part-outline', data={'file': stepped_part()}).json
    depths = {f['id']: f['cadDepths'] for f in geo['features']}
    assert depths == {'p1': [.2, None], 'p2': [.2, .35], 'outer': []}
    plan = {f['id']: dict(operation=f['suggested'], tool='main', depth='cad') for f in geo['features']}
    part = dict(file_index=0, operations=plan)
    res = client.post('/process-job', data={'job': json.dumps(dict(parts=[part], tool_diameter=.25, thickness=.5)),
                                            'file_0': stepped_part()})
    assert res.status_code == 200, res.json
    code = res.json['gcode']
    floors = {round(float(z), 4) for z in re.findall(r'^G[123] .*?Z(-?[\d.]+)', code, re.M)}
    assert {.3, .15} <= floors
    assert lowest_z(code) < 0
    # Deeper steps start on the floor already cleared, not at the stock top.
    assert 'Z0.2973' in code or any(.29 < z < .3 for z in floors)


def test_contour_side_flips_cutter_offset(client):
    def xs(side, key):
        res = submit(client, {key: dict(operation='contour', tool='main', depth=.1, side=side)})
        assert res.status_code == 200, res.json
        return [float(x) for x in re.findall(r'^G[123] X(-?[\d.]+)', res.json['gcode'], re.M)]
    # p1 spans X4 to X5; a .25" cutter runs .125" inside or outside the line.
    assert min(xs('inside', 'p1')) > 4.1 and max(xs('inside', 'p1')) < 4.9
    assert min(xs('outside', 'p1')) < 3.9 and max(xs('outside', 'p1')) > 5.1
    # The outline spans X0 to X8 and defaults to outside.
    assert min(xs(None, 'outer')) < -.1
    assert min(xs('inside', 'outer')) > .1 and max(xs('inside', 'outer')) < 7.9
    res = submit(client, {'p1': dict(operation='contour', tool='main', side='sideways')})
    assert res.status_code == 400


def tab_lifts(code, tab_z='0.1500'):
    """(x, y) where the cutter lifts to tab height on the final outline pass."""
    lines = code.splitlines()
    return [tuple(float(v) for v in re.findall(r'[XY](-?[\d.]+)', lines[i - 1])[:2])
            for i, line in enumerate(lines) if line.startswith(f'G1 Z{tab_z}') and i]


def submit_tabs(client, tabs, rotation=0, mirror=False):
    plan = dict.fromkeys(['h0', 'h1', 'h2', 'p1', 'p2'], {'operation': 'skip'})
    plan['outer'] = dict(operation='contour', tool='main', tabs=tabs)
    part = dict(file_index=0, operations=plan, rotation=rotation, mirror=mirror)
    return client.post('/process-job', data={'job': json.dumps(dict(parts=[part], tool_diameter=.25, thickness=.25)),
                                             'file_0': coupon()})


def test_contour_tabs_auto_none_and_manual(client):
    auto = submit_tabs(client, 'auto')
    assert auto.status_code == 200, auto.json
    assert 'evenly spaced' in auto.json['gcode']
    none = submit_tabs(client, 'none')
    assert none.status_code == 200 and '(Tabs:' not in none.json['gcode']
    # Two tabs drawn on the 8x4 outline: middle of the bottom edge and middle of the top.
    res = submit_tabs(client, [[4, 0], [4, 4]])
    assert res.status_code == 200, res.json
    code = res.json['gcode']
    assert '2 placed manually' in code
    lifts = tab_lifts(code)
    assert lifts and all(abs(x - 4) < 1 for x, _ in lifts)
    # Rotated a quarter turn and flipped, the tabs follow the part: the 8" edges are now
    # vertical, so the tabs sit at mid-height on the left and right.
    turned = submit_tabs(client, [[4, 0], [4, 4]], rotation=90, mirror=True)
    assert turned.status_code == 200, turned.json
    lifts = tab_lifts(turned.json['gcode'])
    assert lifts and all(abs(y - 4) < 1 for _, y in lifts)
    assert submit_tabs(client, [[1, 'x']]).status_code == 400
