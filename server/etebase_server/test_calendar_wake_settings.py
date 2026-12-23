import pytest
from django.core.exceptions import ImproperlyConfigured

from etebase_server.settings import _calendar_wake_origin


@pytest.mark.parametrize("origin", ["https://push.example.org", "https://ntfy.sh", "https://a-1.b.xn--p1ai"])
def test_valid_origins(origin):
    assert _calendar_wake_origin(origin) == origin


@pytest.mark.parametrize("origin", ["", None])
def test_empty_turns_the_feature_off(origin):
    assert _calendar_wake_origin(origin) == ""


@pytest.mark.parametrize("origin", [
    "http://push.example.org", "push.example.org", "https://localhost", "https://127.0.0.1", "https://[::1]",
    "https://push.example.org/", "https://push.example.org:443", "https://push.example.org?x", "https://PUSH.example.org",
    "https://user@push.example.org", "https://push..example.org", "https://-push.example.org", "https://push.example.org.",
    "https://push.example.org\n", "https://*.example.org", "https://" + "a" * 64 + ".org", "https://" + "a." * 126 + "org",
    42,
])
def test_invalid_origin_stops_startup_without_repeating_it(origin):
    with pytest.raises(ImproperlyConfigured) as error:
        _calendar_wake_origin(origin)
    assert str(origin) not in str(error.value)
