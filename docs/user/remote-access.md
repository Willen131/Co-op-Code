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

The computer must remain running and connected to Tailscale. You can add the web page to your
phone's home screen after pairing. When using a proxy such as Clash TUN, route
`100.64.0.0/10` and `*.ts.net` directly on both devices.
