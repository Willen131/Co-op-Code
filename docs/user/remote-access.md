# Local access

Start the server on your computer and use the local URL it prints. See the [installation instructions](../../README.md).

## Connect a phone with Tailscale

Install Tailscale on the computer and phone. Sign in with the same Tailscale user on both devices.
In the [Tailscale DNS settings](https://login.tailscale.com/admin/dns), enable **MagicDNS** and
**HTTPS Certificates**.

1. In the desktop app, open **Settings → Mobile Access** and choose **Check again**.
2. Enable **Tailscale mobile access**, then generate a pairing QR code. It expires after three
   minutes and can be used once.
3. Scan the code with the phone camera and open the link in your browser. You can open existing
   Code threads, send messages, and respond to approvals. Work runs on the computer.
4. Use **Paired devices** on the computer to remove a phone's access. Turning Mobile Access off
   disconnects all phones. The app does this on quit by default.

A paired phone can switch API delegation on or off from the model picker or **Settings → API delegation**. This changes the setting for the whole environment. Configure model credentials and delegation targets on the desktop.

Open **Settings → Mobile Access** on the phone to browse shared files. The default scope follows the current project on the desktop. From the same settings page on the desktop, choose **Project and selected folders** to add or remove directories, or **All local drives** to browse across disks. Narrowing the scope applies to subsequent requests. Phone file sharing is read-only. Hidden entries, private-key files, server state and linked paths are excluded. Text previews support UTF-8 files up to 1 MiB. Images and downloads support files up to 16 MiB.

The computer must remain running and connected to Tailscale. You can add the web page to your
phone's home screen after pairing. When using a proxy such as Clash TUN, route
`100.64.0.0/10` and `*.ts.net` directly on both devices.
