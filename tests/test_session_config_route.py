"""A browser cannot replace the server's machine or tool table."""
from frc_cam_gui_app import app


def test_locked_profile():
    client = app.test_client()
    with client.session_transaction() as session:
        session['app_verified'] = True
        session['upload_config_data'] = {'team': {'name': 'Override'}}
    for body in ({}, {'yaml': 'team: {name: Override}'}):
        assert client.post('/session/config', json=body).status_code == 403
    page = client.get('/?project=test').get_data(as_text=True)
    assert 'Override' not in page
    assert 'defaultTool: 0.25' in page
    assert 'Baywatch Robotics' in page
