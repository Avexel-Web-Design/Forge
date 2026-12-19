"""Keep mock Onshape traffic separate from real classroom usage."""
import pytest


@pytest.fixture(autouse=True)
def isolate_budget(monkeypatch, tmp_path):
    monkeypatch.setattr('onshape_budget.ROOT', tmp_path / 'budget')
