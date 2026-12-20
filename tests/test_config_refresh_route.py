"""The private install never looks up a user's config on Onshape."""
from unittest.mock import patch

from frc_cam_gui_app import app


def test_server_profile_in_both_modes():
    client = app.test_client()
    with patch('onshape_integration.OnshapeClient._make_api_request') as call:
        for path in ('/?project=test', '/onshape/element-panel'):
            html = client.get(path).get_data(as_text=True)
            assert 'Baywatch CAM' in html and '49.0' in html
            assert '/config/refresh' not in html
            assert '6061 Aluminum' in html and 'SRPP' in html
        assert client.get('/config/refresh').status_code == 403
        call.assert_not_called()


def test_no_external_access():
    assert app.test_client().get('/', environ_overrides={'REMOTE_ADDR': '192.0.2.3'}).status_code == 403
