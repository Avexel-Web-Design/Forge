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
    assert re.findall(r'^M6 T(\d+)', code, re.M) == ['2', '3', '2']
    pocket, rest = code.split('M6 T3')
    drill, contour = rest.split('M6 T2')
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
    values.update(wasteboard=.004, drill_slot=7, drill_step=.02)
    assert client.put('/api/machine', json=record).status_code == 200
    assert client.put('/api/machine', json=record).status_code == 400
    assert app.test_client().get('/api/machine').json['values'] == values
    code = submit(client, {'h1': dict(operation='drill')}).json['gcode']
    assert 'M6 T7' in code and 'M6 T3' not in code
    assert 'G1 Z0.2300' in code and lowest_z(code) == -.004
    for change in [dict(wasteboard=.5), dict(main_slot=7), dict(main_step=0), dict(detail_slot=1.1)]:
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
    assert re.findall(r'^M6 T(\d+)', code, re.M) == [str(number)]
    assert 'G0 ' + xy in code
    assert lowest_z(code) == .13
    assert 'G83' not in code and 'PERIMETER' not in code


@pytest.mark.parametrize('op', ['pocket', 'contour'])
@pytest.mark.parametrize('tool,number', [('detail', '1'), ('main', '2')])
def test_mill_choice(client, op, tool, number):
    result = submit(client, {'outer': dict(operation=op, tool=tool, depth=.05)})
    assert result.status_code == 200, result.json
    code = result.json['gcode']
    assert re.findall(r'^M6 T(\d+)', code, re.M) == [number]
    assert ('PERIMETER' in code) == (op == 'contour')
    assert lowest_z(code) == .2


def test_different_tools_and_order(client):
    result = submit(client, {'h2': dict(operation='pocket', tool='main'),
                             'p2': dict(operation='hole'), 'p1': dict(operation='none'),
                             'outer': dict(operation='contour', tool='detail')})
    code = result.json['gcode']
    assert re.findall(r'^M6 T(\d+)', code, re.M) == ['2', '3', '1']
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
