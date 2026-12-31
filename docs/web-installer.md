# Web installer

`web/` installs a DiamaneOS image set from a Chromium-based browser over WebUSB. It is a fork of
GrapheneOS's web installer and runs the same steps as the image set's `flash-all.sh`
([install steps](install-steps.md)).

## What it does

- Downloads the latest stable release for the connected phone from `releases.diamaneos.de`
  ([release download](#release-download)), or reads an image set from a local folder. It sends
  nothing about the phone.
- Checks each file it uses against the set's `SHA256SUMS` before the first write: every image the
  install writes, `build.json` and `flash-all.sh`.
- Takes the steps from `build.json` as the tools do, and refuses a set whose `flash-all.sh` lists
  other `fastboot` commands.
- Refuses a set whose AVB key (`avb_custom_key` in `build.json`) does not sign its own `vbmeta.img`.
  A phone locked with that key would not start.
- Checks the phone before the first write, as `flash-all.sh` does: the set's product, the bootloader
  (not fastbootd), unlocked, and unlocked critical partitions when the set writes firmware.
- Refuses a set for a product that `DEVICES` in `js/package.js` does not list, and unlocks only a
  phone whose product it lists. A new device is one entry there.
- Reads a US Fairphone (Gen. 6), which reports `FP6_US`, as `FP6`: the same phone with the same firmware
  and image sets (`BOOTLOADER_NAMES`).
- Asks the user to confirm that the phone does not run a newer stock release than the set's
  firmware. The bootloader cannot report it.
- Copies an image's AVB footer to the end of a larger partition, as platform-tools `fastboot` does.
- Keeps a log without serial numbers for reports, with buttons to copy it or save it as a text file.
  Each read of the phone's state goes into it: the model, Fastboot Mode or fastbootd, and the lock
  states. The page stores nothing, so each error points to the log before a reload loses it.
- Links open in the same tab. While a phone is connected, a step runs or the last step failed, the browser asks before leaving the page.

## Release download

As GrapheneOS's installer, it reads the channel file, then the factory ZIP.

- `<product>-stable` holds the line the Updater reads. Its first field is the build number.
- It fetches `<product>-factory-<build number>.zip.sig` and the ZIP without cookies or referrer.
- Before it reads the ZIP, it checks the ZIP's SSH signature: the factory keys in `js/release.js`,
  as the tools pin them in `config/release-keys.json`, and the namespace `factory images`.
  - The current key comes first. The key before it stays until a release signed with the current
    one reaches the Stable channel.
  - P-521 and Ed25519 come from WebCrypto. The SHA-512 of the ZIP comes from the hash worker.
- Then it unpacks only the files the install uses from the ZIP's one directory,
  `<product>-factory-<build number>/`, and checks them against `SHA256SUMS` like a folder.
- It refuses a ZIP whose `build.json` names another product or build number than the channel
  file.
- The download and the unpacked files stay in the browser, which may keep them on disk, until the
  page closes.

## Reconnecting

- After a restart the browser reconnects on its own to a phone it was allowed before. The installer
  then reads the phone's state.
- Connect again shows only when that does not happen within 20 seconds, or within 3 seconds for
  fastbootd. fastbootd is another USB device, which the browser asks the user to choose the first
  time. The prompt says to press it only if the installer does not continue on its own.

## Button states

Every button is greyed out while a step runs. A step that is done is greyed out too, and its button
says so. It is offered again when it is needed again. `js/buttons.js` holds these rules.

- **Connected** while a phone is connected. **Bootloader unlocked** and **Critical partitions
  unlocked** while the phone reports them.
- **Downloaded** with the build number, while the download is the set in use, the connected phone is
  its product and the channel still names it. The channel is read again when a phone connects, when
  the page is shown again and before the install. A newer release there stops the install, as in
  GrapheneOS's installer.
- **Installed** while a lock is offered, and after the install or the last lock until a phone
  connects again or another set is chosen. A restart before the lock, or a failed lock that ends
  the offer, ends it too, because the user then installs again.
- While a lock is offered, the download and the folder and file choices are greyed out.
- **Critical partitions locked** once the installer has read them locked after the install, on the
  same connection.
- A failed step stays offered. A new image set clears its firmware confirmation.

## Unlocking

- **Unlock bootloader** runs `fastboot flashing unlock` and **Unlock critical partitions** runs
  `fastboot flashing unlock_critical`. The user confirms each on the phone, and each erases it.
- Both need `flashing get_unlock_ability` to report 1. Otherwise the installer asks the user to turn
  on OEM unlocking. If the bootloader refuses that command or gives no number, the installer sends the
  unlock anyway and shows the bootloader's answer if it refuses. The Log records the reply.
- Unlocking the critical partitions also needs `oem device-info` to report their lock state.
- The lock checks below still need both answers.
- After the command the installer waits for the phone to restart and come back to Fastboot Mode,
  then reads its state.
- After an unlock the phone may start Android. The user turns it off and returns it to Fastboot
  Mode. An Android start after the first unlock turns OEM unlocking off, and the critical unlock is
  then refused.

## Locking

A set may be locked when `build.json` has `never_lock: false` and names a key in
`avb_custom_key`. Its install ends with `flash avb_custom_key`, the checked slot and
`reboot-bootloader`, so the phone waits in the bootloader.

A test build (`signing: public-test-keys`, `never_lock: true`) that names its public test key in
`avb_custom_key` may be locked only on request.

- The page shows a warning: anyone can sign images and updates the locked phone accepts. The user
  should unlock it again after the test, or install properly signed images.
- Only when the user ticks the box under the warning before the install does the install end with
  the key, as above. Otherwise it starts Android as usual.
- The key must sign `vbmeta.img`, as for any set with a key.

Two buttons lock it, each enabled only when its turn comes.

**Lock critical partitions**:

1. Is offered only on the connection the install ended on. A restart or a disconnect after the
   install ends the offer, because Android might have started. Another install starts it again.
2. Checks that the phone reports the set's product, is in the bootloader, still unlocked, reports
   its critical lock state, and that `flashing get_unlock_ability` reports 1.
3. Sends `fastboot flashing lock_critical`, once, after the user's click. The user confirms on the
   phone. The recovery wipes the phone, finds the request the set's `misc.img` carries and restarts
   into the bootloader by itself.
4. Waits for the phone to come back to the bootloader. If it is not back within five minutes, for
   example because Android started, the installer stops and leaves the bootloader unlocked.
5. Checks the phone again as in step 2, and that the critical partitions are now locked.

**Lock bootloader**:

1. Is offered only on the connection the critical lock ended on, or straight after the install
   when the critical partitions are already locked.
2. Checks the phone as before, with the critical partitions locked.
3. Sends `fastboot flashing lock`, once. The user confirms on the phone.
4. Waits for the phone to restart. It erases itself and starts DiamaneOS, as after GrapheneOS's
   installer. The warning screen at each start shows the lock: yellow when locked, orange when
   still unlocked.

- This is the stock relock order, which `flash-all.sh` prints. Android must not start between the
  two locks.
- The installer never locks any other set with `never_lock: true`, such as one signed with
  qualification keys.

## When the phone stops answering

The bootloader stops answering when a reply to a command is cut off, and only a restart frees it.

- The installer reads every reply to its end. fastboot.js gives up on a `getvar` after 10 seconds
  and leaves its read pending, so the installer replaces that call with one that waits.
- A USB transfer left unanswered for 60 seconds while flashing, 30 seconds for any other command or
  5 minutes for an unlock or lock counts as a dead bootloader.
- The installer then never closes the connection. It asks the user to restart the phone into
  Fastboot Mode with the buttons `DEVICES` names for it, and sends nothing more until the phone
  is a new USB device.
- After the restart that ends an install with a key, a WebUSB transfer error counts as a stall too.
  Once the phone is back, the installer checks it again: the set's product, the bootloader
  unlocked, the set's slot active and `flashing get_unlock_ability` 1. Only then does it offer the
  lock, and only to the install that just ran in the same page. If a check fails, the lock stays
  off and the message says why.
- The phone can leave USB before its answer to a restart, unlock or lock command arrives. When
  the command went out and only reading the answer failed, the installer goes on as after the
  restart and checks the phone once it is back. The last lock cannot be checked, so the page says
  that it cannot tell and points to the colour of the start screen.
- A USB connection lost while writing stops the install with what to do. In Fastboot Mode the
  bootloader or firmware may be only partly written, so the phone must not restart before the
  next install. In fastbootd it may.
- Links in the page's text open in a new tab, so that the page keeps its log and download.

## fastbootd

The bootloader can stall while it writes `super.img`, so the logical partitions are written in
fastbootd instead.

- Before the boot images it cancels an update the OS left pending, if `getvar
  snapshot-update-status` reports one.
- After the boot images it writes the set's `misc.img`. An unlock leaves an erase request in misc.
  Recovery would run it instead of fastbootd, and Android would then start without its system
  partitions.
- Then it selects `flash.slot` and checks that `getvar current-slot` reports exactly that slot.
  Then it runs `reboot-fastboot`.
- A set whose `flash-all.sh` lacks these steps lists other steps, and the installer refuses it.
- Once the phone is back, it checks that it is in fastbootd and is the same product.
- It writes the empty layout from `super_empty.img`, then each logical partition to `flash.slot`.
- It runs `reboot-bootloader` and checks the product, the bootloader and the unlock state again
  before the data images.
- fastbootd is a new USB device to the browser, so the user may have to choose the phone again.
- A stall or an error stops the install and links to the recovery page. The user runs the whole
  install again.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `js/install.js` | The page and its script, from GrapheneOS's `web.html` and `web-install.js` |
| `recovery.html` | What to do when an install or a lock fails |
| `stock.html` | Returning to the device maker's stock OS and locking it there |
| `style.css`, `fonts/` | The website's look, with its Sofia Sans font ([licence](../web/fonts/OFL.txt)) |
| `js/package.js` | The supported devices (`DEVICES`). Reads `build.json`, `SHA256SUMS` and `flash-all.sh`, builds the steps |
| `js/release.js` | The release download: the channel file, the factory ZIP, its signature and its files |
| `js/buttons.js` | Which buttons are offered and what they say |
| `js/flow.js` | The fastboot steps, the dead bootloader watchdog, the switches to fastbootd and back, and the lock |
| `js/hash.js`, `js/hash-worker.js`, `js/sha256.js`, `js/sha512.js` | SHA-256 and SHA-512 of large files in workers |
| `js/fastboot/ffe7e270/` | GrapheneOS's fastboot.js build, unchanged ([NOTICE](../web/js/fastboot/ffe7e270/NOTICE)) |
| `nginx/` | The security headers, and the website locations that serve the installer |
| `serve.py` | A local server for tests, with the same headers |
| `test/` | Node tests, and fixtures made with the tools' `flash_all.py`: two image sets and a signed release |

## Security headers

`nginx/base.conf` goes on every installer response. `nginx/installer.conf` goes on the installer page
and `nginx/general.conf` on every other installer file. They follow GrapheneOS's headers, with these differences:

- `connect-src` allows only `https://releases.diamaneos.de`, for the release download.
- `worker-src 'self'` instead of `child-src 'self'`, for the hash workers.
- Trusted Types on the installer page too, with one policy that only creates the hash worker's URL.
- HSTS as the website sends it: with subdomains, without preload.
- `clipboard-write` for the installer page, for the log's Copy button.

No analytics, fonts or files from other hosts. [Hosting](hosting.md) describes how the website serves it.

## Testing locally

- `python3 web/serve.py` serves the installer on <http://localhost:8780/> with the headers.
  Browsers allow WebUSB on localhost without a certificate.
- `--releases web/test/fixture-release` also serves that folder as the release host on the next
  port, with its cross-origin headers. The page it serves takes that host and the folder's
  `allowed_signers` keys instead of the real ones.
- `node --test web/test/installer.test.mjs` runs the tests. They need no phone.
- `test/fixture` is a test build with its public test key, locked only on request.
  `test/fixture-relock` installs a key and stops for the lock.
- `test/flash-all-commands.json` holds the steps `flash_all.commands()` returns for each, those of
  the test build's lock, and the factory keys the tools pin.
- `test/fixture-release` is the lockable set as a release, signed with a throwaway P-521 key that
  `allowed_signers` names first. `.ed25519.sig` signs it with the throwaway Ed25519 key after it.
  Its ZIP has the ZIP64 records of a ZIP larger than 4 GiB.
- After a change to `flash_all.py` in the tools, run `python3 -B web/test/make-fixture.py <tools
  checkout>` and the tests again.

## Upstream

- Forked from [grapheneos.org](https://github.com/GrapheneOS/grapheneos.org) at
  `0299c978e9b9f3c841498f7291c8ae901bc4d831`: `static/install/web.html`, `static/js/web-install.js`
  and `static/js/fastboot/ffe7e270/fastboot.min.mjs` with its source map.
- fastboot.js is GrapheneOS's fork at `ffe7e270061b95fe0f0f3abd1aa7d3c28999d1d9`.
- The Pixel parts are gone: the factory zip flash and the custom AVB key removal. The stock page
  lists the key removal as a command.
- The release download is written for DiamaneOS's factory ZIP, and it checks the ZIP's signature.
- GrapheneOS's licence and notices are in [web/LICENSE](../web/LICENSE) and the fastboot.js
  [NOTICE](../web/js/fastboot/ffe7e270/NOTICE).
