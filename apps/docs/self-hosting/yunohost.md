# YunoHost

SilentSuite is not in the YunoHost app catalogue yet. Install the package from the SilentSuite repository (YunoHost 12.1.17 or later, amd64):

```bash
git clone --depth 1 https://github.com/silentsuite-io/silentsuite
sudo yunohost app install ./silentsuite/self-host/yunohost/silentsuite_ynh --args "domain=cal.example.org&init_main_permission=all_users"
```

Replace `cal.example.org` with a domain or subdomain of its own, with a trusted HTTPS certificate on port 443.

## Create your account

1. Sign in to the YunoHost portal as an administrator, then open `https://cal.example.org/signup` in the same browser.
2. Enter the installation password: `sudo yunohost app setting silentsuite owner_password`.
3. Choose your own account password. It encrypts your data and cannot be recovered.

More: see the [YunoHost package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/yunohost/silentsuite_ynh/doc/ADMIN.md).
