# Setup guide: Rivet Console, step by step

*For the person installing and testing Rivet Console for the first time. Follow the parts in order. Each step says what you should see.*

Screenshots marked **📷 CAPTURE** are screens that only exist on your own Windows PC or in your Rivet portal; please take them as you go (Windows key + Shift + S) and save them in `docs/images/` using the file name shown. The other screenshots were taken from the app itself, on the **Linux test setup** (no window manager), so they show the app's contents without the Windows title bar, and the first-launch prompt is the Linux dialog style and shows a local test address instead of your `https://` Rivet address. On Windows you will see a normal window frame and the Windows message box. Replace them with your own Windows captures as you test if you want an exact match; the wording and layout of the app itself are the same.

> **Where things stand.** The app and the server are ready to test. The **Connect button inside RivetIT and RivetMSP is not there yet**: those products have to be updated first (see Part 0). Until then you can test everything in the app with *direct mode* (Part 4), which signs in to MeshCentral by hand.

---

## Part 0. What has to be ready first

| Piece | Needed for | Ready? |
|---|---|---|
| **Rivet Mesh server** (this repository's `server/`) or your own MeshCentral | everything | Yes |
| **Rivet Console** installer | everything | Yes (pre-release, unsigned) |
| **A Windows PC to install it on**, Windows 10 or 11, 64-bit | the app | You |
| **A computer to control**, with the agent installed | a session | You |
| **RivetIT / RivetMSP with console support**, on a Rivet Core release that includes the launch feature | the one-click **Connect** button | **Not yet.** Both products still need updating. Watch for a changelog entry that mentions "Rivet Console" |

---

## Part 1. Run the server (administrator, about 15 minutes)

You need a Linux machine with Docker, a DNS name (for example `mesh.example.com`) and a web server or proxy in front that holds your HTTPS certificate.

1. Download the server bundle `rivet-mesh-server-<version>.tar.gz` from the [latest release](https://github.com/TheTractorHacker/rivet-mesh/releases) and unpack it.
2. In a terminal:
   ```
   cd server
   ./scripts/setup.sh mesh.example.com 10.0.0.5
   ```
   Replace the name with yours and `10.0.0.5` with the IP address of your reverse proxy. You should see *Created .env (mode 600)*.
3. Start it: `docker compose up -d --build`. Wait a minute, then `docker compose ps` should show the service as **healthy**.
4. Point your reverse proxy at it: `mesh.example.com` port 443 to `127.0.0.1:4430`, with **WebSockets enabled** and a long read timeout. (Examples are in `server/README.md`.)
5. Open `https://mesh.example.com` in a browser. You should see a sign-in page titled **Rivet Mesh**.

   📷 **CAPTURE** `docs/images/01-mesh-login.png`: the sign-in page.

6. Create the first administrator: `./scripts/create-account.sh admin --admin` (choose a password of 12 or more characters).
7. Sign in as `admin`.

**Write down the login key.** It is the long value `RIVET_MESH_LOGIN_KEY` in the file `server/.env`. Rivet needs it in Part 3. Treat it like a password and do not paste it into chat or email.

---

## Part 2. Install the agent on the computer you want to control (about 5 minutes)

1. In the Mesh web page, sign in as the administrator and open **My Devices**.
2. Create a **device group** if you have none (for example *Test computers*), then open it.
3. Click **Add Agent**, choose **Windows (64-bit)** and download the installer.

   📷 **CAPTURE** `docs/images/02-add-agent.png`: the Add Agent screen.

4. Copy it to the computer you want to control. Run it **as administrator** and choose **Install**. It installs a background service called **Rivet Remote Agent**.
5. Back in the Mesh page, the computer should appear in the group with a **green** indicator within a minute.

   📷 **CAPTURE** `docs/images/03-device-online.png`: the device online in the group.

If it never appears, check that the computer can reach `https://mesh.example.com` and that your proxy allows WebSockets.

---

## Part 3. Connect Rivet to the server

*These are the settings that Rivet will use. The wording on the screens may differ slightly in the released RivetIT and RivetMSP.*

1. In RivetIT or RivetMSP, open the remote / Mesh settings as an administrator.
2. Enter: **Server** `https://mesh.example.com`, the **login key** from Part 1, and the account template `rivet-{user_id}`.
3. Turn on **Use Rivet Console (desktop app)**.
4. Set **Public base URL** to the address people use to reach Rivet (https, no path).
5. Optional: **Console download URL**. Use the [releases page](https://github.com/TheTractorHacker/rivet-mesh/releases) until a full (non-pre-release) version exists.
6. Create one Mesh account for each technician, named `rivet-<their Rivet user id>`: `./scripts/create-account.sh rivet-12` (the script gives it a random password nobody knows; Rivet signs people in with short-lived logins, never a password). An automatic way for Rivet to do this is being built.

📷 **CAPTURE** `docs/images/04-rivet-settings.png`: the Rivet settings screen once it exists.

---

## Part 4. Install the app on the technician's Windows PC (about 5 minutes)

1. Download `Rivet-Console-Setup.exe` from the [releases page](https://github.com/TheTractorHacker/rivet-mesh/releases) (use the **Assets** list).
2. Double-click it. Windows may show **Windows protected your PC** because the installer is not code-signed yet. Click **More info**, then **Run anyway**.

   📷 **CAPTURE** `docs/images/05-smartscreen.png`: the SmartScreen warning (and the second screen after *More info*).

3. The installer does not ask for administrator rights. Choose the folder (the default is fine) and finish. The app starts.
4. You should see a small window: **Rivet Console is ready. Launch sessions from Rivet.**

   ![The status window](images/10-status-window.png)

That is normal. **The app has no sign-in screen**: sessions start from Rivet.

### Testing before Rivet's Connect button exists (direct mode)

Direct mode lets you sign in to MeshCentral yourself so you can try everything in the app. It is **off by default** and only an administrator can switch it on.

1. Open **PowerShell as Administrator** and run:
   ```
   New-Item -Path HKLM:\Software\RivetConsole -Force | Out-Null
   New-ItemProperty -Path HKLM:\Software\RivetConsole -Name AllowDirectMode -Value 1 -PropertyType DWord -Force
   ```
2. Close and reopen Rivet Console. A **Sign in** screen appears.
3. Enter the Mesh server address, your Mesh user name and password, then **Sign in**. Your computers are listed with a green dot when online.
4. Next to a computer, click **Remote**. The arrow beside it offers Terminal, PowerShell, Files and Chat.

To turn direct mode off again, delete that registry value and restart the app.

---

## Part 5. The one-click launch (when RivetIT / RivetMSP support it)

1. Sign in to Rivet as usual. Open a device and click **Connect**.
2. The browser asks whether to open Rivet Console. Allow it (tick *Always allow* to stop being asked).

   📷 **CAPTURE** `docs/images/06-browser-prompt.png`: the browser's "Open Rivet Console?" prompt.

3. **The first time only**, the app asks two questions. Read them; they protect you from a forged link.
   * **Allow Rivet at `https://rivet.example.com` to open remote sessions?** Choose **Allow** if it is your organisation's Rivet address.
   * **Connect to this Mesh server for sessions from Rivet?** It shows the Mesh server name. Choose **Allow** if it is your Mesh server.
   * If your Mesh server uses a self-signed certificate you will also see **Trust this Mesh server's certificate?** with a fingerprint to compare.

   ![The first-launch approval prompt](images/11-trust-prompt.png)

4. The session window opens: **`<computer name> Connected  fps:<n>`**.

   ![A remote desktop session](images/12-desktop-session.png)

You should never be asked for a password.

---

## Part 6. Using a session

| You want to | Do this |
|---|---|
| **Control the computer** | Click in the window and use the mouse and keyboard. Fullscreen and quality settings are in the toolbar |
| **Copy text to or from the remote computer** | Copy as normal and paste on the other side (text only). The toolbar has **Send clipboard** and **Get clipboard** if auto-sync is off |
| **Send a file** | Drag it from Windows Explorer onto the remote screen. A progress list shows the upload. *(Whether this is allowed in one-click sessions is a Rivet setting; see "Troubleshooting".)* |
| **Browse and move files** | Open **Files**: your PC on the left, the remote computer on the right. Drag between them, or use **Send** and **Receive** |
| **Run commands** | Open **Terminal** or **PowerShell** |
| **Switch monitor** | If the computer has several screens, pick one in the toolbar |
| **Lock the remote keyboard and mouse** | Toolbar: **Lock device input** |

![The file manager](images/13-file-manager.png)

Closing the window ends the session.

---

## Part 7. Test checklist

Work through `docs/TESTING.md` (sections A and B now, section C when Rivet supports the Connect button). If something fails, send:

* what you did and what you saw (a screenshot helps),
* the log: **Help > Open log folder**, then send `console.log` (it contains no passwords or tokens).

---

## Troubleshooting

| You see | Likely cause and fix |
|---|---|
| *This link has expired or was already used. Launch again from Rivet.* | The one-time link works once and for under a minute. Click Connect again |
| *Approval required: ...* | The client's policy needs an approval first. Ask your administrator |
| *Too many attempts. Wait a minute...* | Too many launches in a short time. Wait, then try again |
| *This version of Rivet Console is too old.* | Install the newest version from the releases page |
| *Could not reach Rivet at ...* | The PC cannot reach your Rivet address. Check network or proxy |
| *Rivet did not accept the connection as secure (HTTPS).* | A Rivet server setting (proxy not marked as secure). Tell the Rivet administrator |
| *Waiting for a desktop on the device...* | Nobody is signed in on the remote computer, or its screen is locked. Normal |
| The device never shows online | The agent cannot reach the Mesh server. Check DNS, HTTPS and that the proxy allows WebSockets |
| Dropping a file does nothing and says file transfer is not enabled | Rivet has not allowed drag-and-drop for desktop sessions. Use **Files**, or ask the Rivet administrator to enable it |
| Windows warns about the installer | It is not code-signed yet. *More info > Run anyway*, and check the SHA-256 on the release page |
| The sign-in screen is missing | Correct: direct mode is off. Sessions start from Rivet (or enable direct mode for testing, Part 4) |
