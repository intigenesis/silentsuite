"""Image HEALTHCHECK for the opt-in setup mode (ETEBASE_SELF_HOST_SETUP=true).

Healthy while the server answers its discovery route without a server error, the same
probe the self-host packages declare in their compose files (which override this one).
"""

import http.client
import os
import sys

# Outside the opt-in mode the image must behave as before: no probe, no health verdict.
if os.environ.get("ETEBASE_SELF_HOST_SETUP", "").lower() not in ("true", "1", "yes"):
    sys.exit(0)

# Send a Host that ETEBASE_ALLOWED_HOSTS accepts, so the probe tests the server, not the
# host check: the first entry, a leading-dot domain without its dot, "*" as localhost.
hosts = [host.strip() for host in os.environ.get("ETEBASE_ALLOWED_HOSTS", "").split(",") if host.strip()]
host = hosts[0].lstrip(".") if hosts and hosts[0] != "*" else "localhost"

try:
    connection = http.client.HTTPConnection("127.0.0.1", 3735, timeout=5)
    connection.request("GET", "/api/v1/authentication/is_etebase/", headers={"Host": host})
    sys.exit(0 if connection.getresponse().status < 500 else 1)
except OSError:
    sys.exit(1)
