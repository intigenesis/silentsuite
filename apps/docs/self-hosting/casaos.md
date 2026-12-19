# CasaOS and ZimaOS

SilentSuite is not in the CasaOS app store yet. Install it as a custom app:

1. Copy the [SilentSuite compose file](https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/casaos/SilentSuite/docker-compose.yml).
2. In the dashboard, click **+** › **Install a customized app** › **Import**.
3. Paste the file, click **Submit**, then **Install**.

SilentSuite listens on port `39128`. Put it behind your own HTTPS reverse proxy or tunnel before you sign up: sign-up only works over HTTPS, and CasaOS and ZimaOS do not add it.

## Create your account

1. Open your HTTPS address and choose **Sign up**.
2. Enter the installation password from `/DATA/AppData/silentsuite/installation-password/password.txt` (Files app).
3. Choose your own account password. It encrypts your data and cannot be recovered.

Proxy settings, backup and restore: see the [CasaOS package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/casaos/README.md).
