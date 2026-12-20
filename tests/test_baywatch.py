import io
import json

import ezdxf
import pytest

from frc_cam_gui_app import app, limiter


def sheet(diameter=.125):
    doc = ezdxf.new(units=1)
    model = doc.modelspace()
    model.add_lwpolyline([(0, 0), (5, 0), (5, 3), (0, 3)], close=True)
    for x, d in enumerate([.5, diameter, .201], 1):
        model.add_circle((x, 1), d / 2)
    stream = io.StringIO()
    doc.write(stream)
    return io.BytesIO(stream.getvalue().encode())


def submit(material='plywood', diameter=.125, **options):
    limiter.reset()
    client = app.test_client()
    with client.session_transaction() as session:
        session['app_verified'] = True
    job = dict(parts=[dict(file_index=0, place_x=x) for x in (0, 6)],
               tool_diameter=.25, material=material, thickness=.25, **options)
    return client.post('/process-job', data={'job': json.dumps(job),
                                             'file_0': (sheet(diameter), 'coupon.dxf')})


@pytest.mark.parametrize('material', ['plywood', 'aluminum_6061', 'polycarbonate', 'srpp'])
def test_sheet(material):
    response = submit(material)
    assert response.status_code == 200, response.json
    code = response.json['gcode']
    assert [line for line in code.splitlines() if line.startswith('M6')] == [
        'M6 T2', 'M6 T1', 'M6 T3', 'M6 T2']
    assert not any(word in code for word in ['G53', 'G49', 'G83', 'TAB REMOVAL'])
    drilling = code.split('M6 T3')[1].split('M6 T2')[0]
    assert drilling.count('G1 Z-0.0080') == 2
    if material == 'aluminum_6061':
        assert 'F250.0  ; Position' in code and 'F35.0  ; Approach' in code
    assert 'PERIMETER' not in code.rsplit('M6 T2', 1)[0]
    assert code.strip().endswith('M30  ; Program end')


def test_reject():
    assert submit(material='unlisted').status_code == 400


def test_geometry_cache_and_usage(tmp_path, monkeypatch):
    from requests import Response
    from onshape_integration import OnshapeClient
    import onshape_budget

    monkeypatch.setattr(onshape_budget, 'ROOT', tmp_path)
    sent = []

    def send(self, method, endpoint, **kwargs):
        sent.append(endpoint)
        res = Response()
        res.status_code = 200
        res._content = b'{"bodies": []}' if method == 'GET' else b'DXF'
        return res

    monkeypatch.setattr(OnshapeClient, '_send_api_request', send)
    for revision in ('xyz', 'xyz', 'next', None, None):
        client = OnshapeClient()
        client.access_token = 'fixture'
        workspace = None if revision else 'live'
        assert client.list_faces('doc', workspace, 'el', microversion_id=revision) == {'bodies': []}
        assert client.export_face_to_dxf('doc', workspace, 'el', 'face', microversion_id=revision) == b'DXF'
    assert len(sent) == onshape_budget.usage() == 8
    assert all(path.endswith(('/bodydetails', '/exportinternal')) for path in sent)


def test_team_machine_setup():
    from baywatch import MACHINE, TOOLS
    from frc_cam_gui_app import _active_team_config

    assert [TOOLS[n]['flutes'] for n in (1, 2)] == [1, 1]
    assert MACHINE['machine']['home_corner'] == {'x': 'negative', 'y': 'positive'}
    assert not MACHINE['tool_changer']['gsender_passthrough_verified']
    assert not _active_team_config().remove_tabs
    assert _active_team_config().park_position is None


def test_hosted_origin_gate(monkeypatch):
    monkeypatch.setenv('BAYWATCH_HOSTED', '1')
    monkeypatch.setenv('FLASK_SECRET_KEY', 'fixture')
    monkeypatch.setenv('CAM_ORIGIN_KEY', 'test-key')
    client = app.test_client()
    assert client.get('/').status_code == 403
    headers = {'X-Cam-Key': 'test-key', 'X-Cam-Account': '42'}
    assert client.get('/', headers=headers).status_code == 200
    with client.session_transaction() as session:
        session['onshape_tokens'] = {'access_token': 'test'}
    headers['X-Cam-Account'] = '43'
    assert client.get('/', headers=headers).status_code == 200
    with client.session_transaction() as session:
        assert 'onshape_tokens' not in session


def test_hosted_budget(monkeypatch):
    import onshape_budget
    from unittest.mock import Mock

    store = {}
    def remote(method, path, data=None):
        if method == 'POST':
            store[path] = store.get(path, 0) + 1
        elif method == 'PUT':
            store[path] = data
        return store.get(path)

    monkeypatch.setattr(onshape_budget, 'REMOTE', 'http://budget.internal')
    monkeypatch.setattr(onshape_budget, 'remote', remote)
    client = Mock(API_BASE='https://example.invalid')
    send = Mock(return_value=Mock(status_code=200, content=b'DXF'))
    for face in ['a', 'a', 'b']:
        response = onshape_budget.request(client, 'POST', '/documents/d/doc/m/rev/e/el/exportinternal',
                                          send, {'json': {'partIds': face}})
        assert response.content == b'DXF'
    assert send.call_count == onshape_budget.usage() == 2

@pytest.mark.parametrize('diameter,op,tool', [
    (.09, 'hole', 'detail'), (.125, 'hole', 'detail'), (.1251, 'hole', 'detail'),
    (.163, 'hole', 'detail'), (.16301, 'hole', 'drill'),
    (.2255, 'hole', 'drill'), (.22551, 'hole', 'main'),
    (.18, 'hole', 'drill'), (.201, 'hole', 'drill'), (.25, 'hole', 'main'),
    (.25001, 'pocket', 'detail'), (.5, 'pocket', 'main')])
def test_circle_defaults(diameter, op, tool):
    limiter.reset()
    client = app.test_client()
    with client.session_transaction() as session:
        session['app_verified'] = True
    data = client.post('/part-outline', data={'file': (sheet(diameter), 'plate.dxf')}).json
    item = next(f for f in data['features'] if f['id'] == 'h1')
    assert item['holeTool'] == (tool if op == 'hole' else 'main')
    assert (item['suggested'], item['suggestedTool']) == (op, tool)
    code = submit(diameter=diameter).json['gcode']
    if op == 'hole':
        number = {'detail': 1, 'main': 2, 'drill': 3}[tool]
        phase = code.split(f'M6 T{number}', 1)[1].split('M6 T', 1)[0]
        assert 'G0 X2.0000 Y1.0000' in phase
    else:
        assert 'G0 X2.0000 Y1.0000' not in code


def test_job_tool_order():
    code = submit(tool_order=['drill', 'detail', 'main']).json['gcode']
    assert [line for line in code.splitlines() if line.startswith('M6')] == [
        'M6 T3', 'M6 T1', 'M6 T2']
    assert code.index('INTERIOR') < code.index('PERIMETER')
    assert submit(tool_order=['main', 'main', 'drill']).status_code == 400
