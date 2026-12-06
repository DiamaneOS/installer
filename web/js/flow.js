// @license magnet:?xt=urn:btih:d3d9a9a6595521f9666a5e94cc830dab83b65699&dn=expat.txt MIT

import {
    CRITICAL_UNLOCKED, DEVICES_PAGE, bootHint, canonical, checks, command, isSparse, lockAllowed, restartHint,
    supported, withAvbFooter, writesFirmware,
} from "./package.js";

// How long the phone may leave a USB transfer unanswered before the installer
// takes the bootloader for dead. A part of a large image takes about 20 seconds
// to send, with transfers every few ms. Other commands answer within seconds.
// Unlocking and locking may wait for the user's choice on the phone. After a
// lock the phone may start Android instead of returning to the bootloader.
// After lock_critical the recovery wipes the phone first, then restarts into
// the bootloader by itself, so that return gets longer.
export const SECONDS = { flash: 60, command: 30, confirm: 300, back: 120, wipe: 300 };

const CONFIRM_LOCK = "On the phone, choose to lock with the volume buttons and press Power.";
const LOCK_AGAIN = "It cannot be locked now. Install again, then lock straight after.";

// What WebUSB throws when a transfer fails, for example "A transfer error has occurred".
const TRANSFER_ERROR = "NetworkError";
// What it throws for a transfer started after the phone left USB.
const GONE_ERROR = "NotFoundError";

export class PhoneError extends Error {
    constructor(message) {
        super(message);
        this.name = "PhoneError";
    }
}

export class StallError extends Error {
    constructor(seconds, hint) {
        super(`The phone stopped answering for ${seconds} seconds. ${hint}`);
        this.name = "StallError";
    }
}

// device: a fastboot.js FastbootDevice. ui: connect(), reconnect(message,
// seconds, back, choose) resolving to false if the phone did not leave in time
// and null if it did not come back in time, leave(message, seconds) resolving
// to whether it left, progress(text, fraction), waiting(seconds or null) and
// log(line). choose: the phone comes back as another USB device, which the
// browser may ask the user to choose.
export class Flow {
    #device;
    #ui;
    #seconds;
    #transfers = new WeakMap();
    // The USB device whose bootloader stopped answering. The installer never
    // closes it: a reply cut short leaves the bootloader unable to answer.
    #dead = null;
    // The set installed on this connection and the lock it takes next, "critical" or "bootloader".
    // Set only once every step of the install ran in this page. A reload forgets it.
    #installed = null;
    // The phone's last state, on the USB device it was read from.
    #known = null;
    // The product the phone or the image set last named, for the restart hint.
    #product = null;

    constructor(device, ui, seconds = SECONDS) {
        this.#device = device;
        this.#ui = ui;
        this.#seconds = seconds;
        const run = device.runCommand.bind(device);
        device.runCommand = async (text) => {
            if (this.#isDead()) {
                throw new PhoneError(this.#deadMessage());
            }
            return await run(text);
        };
        // fastboot.js gives up on a getvar after 10 seconds but leaves its read
        // pending, and that read then takes the reply to the next command.
        device.getVariable = async (name) => {
            try {
                const reply = (await device.runCommand(`getvar:${name}`)).text.trim();
                return reply === "" ? null : reply;
            } catch (error) {
                if (error.name === "FastbootError" && error.status === "FAIL") {
                    return null;
                }
                throw error;
            }
        };
    }

    #isDead() {
        return this.#device.device != null && this.#device.device === this.#dead;
    }

    #deadMessage() {
        return `The phone stopped answering. ${restartHint(this.#product)} Then try again.`;
    }

    // Counts the transfers in flight on the current USB device, which changes
    // with every reconnection.
    #watch() {
        const usb = this.#device.device;
        if (usb == null || this.#transfers.has(usb)) {
            return;
        }
        const state = { pending: 0, since: 0 };
        this.#transfers.set(usb, state);
        for (const name of ["transferIn", "transferOut"]) {
            const original = usb[name].bind(usb);
            usb[name] = (...args) => {
                state.pending++;
                state.since = Date.now();
                return original(...args).catch((error) => {
                    state.failed = name;
                    throw error;
                }).finally(() => {
                    state.pending--;
                    state.since = Date.now();
                });
            };
        }
    }

    async #call(action, seconds = this.#seconds.command) {
        if (this.#isDead()) {
            throw new PhoneError(this.#deadMessage());
        }
        this.#watch();
        const usb = this.#device.device;
        const state = this.#transfers.get(usb) ?? { pending: 0 };
        const work = action();
        // A stalled transfer settles when the phone restarts.
        work.catch(() => {});
        const limit = seconds * 1000;
        let timer;
        const stalled = new Promise((_, reject) => {
            timer = setInterval(() => {
                const waited = state.pending > 0 ? Date.now() - state.since : 0;
                this.#ui.waiting(waited >= 10000 ? Math.floor(waited / 1000) : null);
                if (waited > limit) {
                    this.#dead = usb;
                    reject(new StallError(seconds, restartHint(this.#product)));
                }
            }, Math.min(1000, limit / 4));
        });
        try {
            return await Promise.race([work, stalled]);
        } finally {
            clearInterval(timer);
            this.#ui.waiting(null);
        }
    }

    async getvar(name) {
        const reply = await this.#call(() => this.#device.getVariable(name));
        const value = name === "product" ? canonical(reply) : reply;
        if (name === "product" && supported(value)) {
            this.#product = value;
        }
        return value;
    }

    async #command(text) {
        return (await this.#call(() => this.#device.runCommand(text))).text;
    }

    // Sends a command after which the phone restarts. The phone may leave USB
    // before its answer reaches the browser, which then reports a transfer
    // error on reading it. The command went out, so the restart is under way,
    // and what follows waits for the phone and checks it again. Resolves to
    // false when the answer was lost this way.
    async #restarting(text, seconds = this.#seconds.command) {
        this.#watch();
        const state = this.#transfers.get(this.#device.device);
        if (state !== undefined) {
            state.failed = null;
        }
        try {
            await this.#call(() => this.#device.runCommand(text), seconds);
            return true;
        } catch (error) {
            if (![TRANSFER_ERROR, GONE_ERROR].includes(error.name) || state?.failed !== "transferIn") {
                throw error;
            }
            this.#ui.log("The phone left USB before its answer arrived, as it does when it restarts quickly");
            return false;
        }
    }

    async #expect(name, wanted, message) {
        if (await this.getvar(name) !== wanted) {
            throw new PhoneError(message);
        }
    }

    async #restart(message, choose = false) {
        if (!(await this.#ui.reconnect(message, undefined, undefined, choose))) {
            throw new PhoneError(`The phone did not restart. ${restartHint(this.#product)} Then press Connect.`);
        }
    }

    // The phone's state as far as the installer needs it. critical and ability
    // are null in fastbootd or when the bootloader does not report them.
    async state() {
        const product = await this.getvar("product");
        const userspace = await this.getvar("is-userspace");
        const unlocked = await this.getvar("unlocked");
        let critical = null;
        let ability = null;
        if (userspace !== "yes") {
            critical = await this.#optional("oem device-info", (text) => text.includes(CRITICAL_UNLOCKED));
            ability = await this.#optional("flashing get_unlock_ability", (text) => {
                const match = /get_unlock_ability:\s*(\d+)/.exec(text);
                if (!match) {
                    this.#ui.log(`fastboot flashing get_unlock_ability gave no value: ${JSON.stringify(text.trim().slice(0, 200))}`);
                }
                return match ? Number(match[1]) : null;
            });
        }
        const state = { product, userspace, unlocked, critical, ability };
        this.#known = { state, usb: this.#device.device };
        // The model and the lock states, never the serial number.
        const told = (value, text) => (value === null ? "not reported" : text);
        this.#ui.log(`Phone: ${product ?? "no product"}, ${userspace === "yes" ? "fastbootd" : "Fastboot Mode"}`
            + (userspace === "yes" ? "" : `, bootloader ${unlocked === "yes" ? "unlocked" : "locked"}`
                + `, critical partitions ${told(critical, critical ? "unlocked" : "locked")}`
                + `, unlocking ${told(ability, ability === 1 ? "allowed" : `not allowed (${ability})`)}`));
        return state;
    }

    // A bootloader command whose answer the installer can do without: null when the bootloader refuses it.
    async #optional(text, read) {
        try {
            return read(await this.#command(text));
        } catch (error) {
            if (error.name !== "FastbootError") {
                throw error;
            }
            this.#ui.log(`fastboot ${text} failed: ${(error.bootloaderMessage ?? error.message).trim()}`);
            return null;
        }
    }

    // The state last read on this connection, or null.
    known() {
        return this.#device.isConnected && this.#known?.usb === this.#device.device ? this.#known.state : null;
    }

    async #bootloaderChecks(record, critical) {
        for (const check of checks(record)) {
            await this.#expect(check.name, check.wanted, check.message);
        }
        if (critical && writesFirmware(record)
                && !(await this.#command("oem device-info")).includes(CRITICAL_UNLOCKED)) {
            throw new PhoneError("The critical partitions are locked, and the install writes firmware to them. "
                + "Unlock them first.");
        }
    }

    async #flash(partition, file, inBootloader, onProgress) {
        let image = file;
        if (inBootloader && file.size >= 64 && !(await isSparse(file))) {
            const size = parseInt(await this.getvar(`partition-size:${partition}`) ?? "", 16);
            image = await withAvbFooter(file, size);
        }
        await this.#call(() => this.#device.flashBlob(partition, image, onProgress), this.#seconds.flash);
    }

    // Runs the steps from the bootloader. A lost USB connection stops the
    // install with what to do: in Fastboot Mode the bootloader or firmware may
    // be half written, so the phone must not restart before the next install.
    async #run(pkg, steps) {
        const at = { inBootloader: true, step: null };
        try {
            await this.#steps(pkg, steps, at);
        } catch (error) {
            if (![TRANSFER_ERROR, GONE_ERROR].includes(error.name) || at.step?.op !== "flash") {
                throw error;
            }
            this.#ui.log(`The USB connection failed: ${error.message}`);
            const what = `The USB connection to the phone was lost while writing ${at.step.partition}.`;
            throw new PhoneError(at.inBootloader
                ? `${what} Do not restart the phone: its bootloader or firmware may be only partly written. Plug `
                    + "it back in, press Connect and install again while it stays in Fastboot Mode."
                : `${what} The bootloader and firmware are complete. Plug the phone back in. If it shows `
                    + "fastbootd, choose Reboot to bootloader with the volume buttons and press Power. Then press "
                    + "Connect and install again.");
        }
    }

    // The logical partitions are written in fastbootd, between the restarts into it and back.
    async #steps(pkg, steps, at) {
        const record = pkg.record;
        const sizes = steps.map((step) => (step.file === undefined ? 0 : pkg.files.get(step.file).size));
        const total = sizes.reduce((sum, size) => sum + size, 0) || 1;
        let done = 0;
        let inBootloader = true;
        for (const [i, step] of steps.entries()) {
            at.step = step;
            at.inBootloader = inBootloader;
            const count = `(${i + 1} of ${steps.length})`;
            const where = inBootloader ? "" : " in fastbootd";
            if (step.op === "cancel-snapshot") {
                // As fastboot flashall and fastboot.js: only when the bootloader reports a pending update.
                const status = await this.getvar("snapshot-update-status");
                if (status !== null && status !== "none") {
                    this.#ui.log(`${command(step)} (status ${status})`);
                    this.#ui.progress(`Cancelling a pending update ${count}`, done / total);
                    await this.#command("snapshot-update:cancel");
                }
                continue;
            }
            this.#ui.log(command(step));
            if (step.op === "flash") {
                const label = `Writing ${step.partition}${where} ${count}`;
                this.#ui.progress(label, done / total);
                await this.#flash(step.partition, pkg.files.get(step.file), inBootloader,
                    (fraction) => this.#ui.progress(label, (done + fraction * sizes[i]) / total));
            } else if (step.op === "wipe-super") {
                // As fastboot flashall does: fastbootd writes the uploaded empty layout to super.
                this.#ui.progress(`Writing an empty super layout${where} ${count}`, done / total);
                const data = await pkg.files.get(step.file).arrayBuffer();
                await this.#call(() => this.#device.upload("super", data), this.#seconds.flash);
                await this.#command("update-super:super:wipe");
            } else if (step.op === "set-active") {
                this.#ui.progress(`Selecting and checking slot ${step.slot} ${count}`, done / total);
                await this.#command(`set_active:${step.slot}`);
                this.#ui.log("fastboot getvar current-slot");
                await this.#expect("current-slot", step.slot,
                    `The phone did not confirm slot ${step.slot}. The install stopped before restarting.`);
            } else if (step.op === "reboot-fastboot") {
                this.#ui.progress(`Starting fastbootd ${count}`, done / total);
                await this.#restarting(step.op);
                await this.#restart("The phone is starting fastbootd.", true);
                await this.#expect("is-userspace", "yes",
                    "The phone did not start fastbootd. Restart it into Fastboot Mode and install again.");
                await this.#expect("product", record.product, checks(record)[0].message);
                inBootloader = false;
            } else if (step.op === "reboot-bootloader" && i < steps.length - 1) {
                this.#ui.progress(`Returning to Fastboot Mode ${count}`, done / total);
                await this.#restarting(step.op);
                await this.#restart("The phone is restarting into Fastboot Mode.");
                await this.#bootloaderChecks(record, false);
                inBootloader = true;
            } else {
                // The last step: reboot, or reboot-bootloader for the lock.
                await this.#restarting(step.op);
            }
            done += sizes[i];
        }
        this.#ui.progress("Done", 1);
    }

    // A set with a key ends in the bootloader, and the lock follows on that
    // connection. A restart in between could start Android.
    async #finish(pkg, steps, testLock) {
        if (steps.at(-1).op !== "reboot-bootloader") {
            return null;
        }
        await this.#restart("The phone is restarting into Fastboot Mode.");
        const usb = this.#device.device;
        let state;
        try {
            state = await this.state();
        } catch (error) {
            if (!(error instanceof StallError || error.name === TRANSFER_ERROR)) {
                throw error;
            }
            state = await this.#recheck(pkg, steps, usb, error);
        }
        if (state.product !== pkg.record.product || state.userspace === "yes" || state.unlocked !== "yes") {
            throw new PhoneError("The phone did not return to Fastboot Mode unlocked.");
        }
        this.#installed = {
            pkg, usb: this.#device.device, step: state.critical ? "critical" : "bootloader", testLock,
        };
        return state;
    }

    // The bootloader may not answer after the last restart, or the browser may
    // report a transfer error. As after a stall, nothing more goes to that USB
    // device. The user restarts the phone into Fastboot Mode, and the installer
    // checks it again: the lock is offered only if this install's slot is still
    // active and unlocking is still allowed, which an Android start turns off.
    async #recheck(pkg, steps, usb, error) {
        this.#dead = usb;
        this.#ui.log(`Reading the phone's state failed: ${error.message}`);
        const product = pkg.record.product;
        if (!(await this.#ui.reconnect(`The phone did not answer after the install. ${restartHint(product)} `
                + "The installer then checks it again.", this.#seconds.confirm))) {
            throw new PhoneError(`The phone did not restart, so the installer could not check it. ${LOCK_AGAIN}`);
        }
        const slot = steps.findLast((step) => step.op === "set-active")?.slot;
        let state;
        let current;
        try {
            state = await this.state();
            this.#ui.log("fastboot getvar current-slot");
            current = await this.getvar("current-slot");
        } catch (again) {
            if (again instanceof StallError || again.name === TRANSFER_ERROR) {
                this.#dead = this.#device.device;
                throw new PhoneError(`The phone did not answer again. ${restartHint(product)} ${LOCK_AGAIN}`);
            }
            throw again;
        }
        if (state.product !== product || state.userspace === "yes" || state.unlocked !== "yes") {
            throw new PhoneError(`The phone is not in Fastboot Mode with an unlocked bootloader. ${LOCK_AGAIN}`);
        }
        if (current !== slot) {
            throw new PhoneError(`The phone reports slot ${current ?? "none"}, not ${slot}. ${LOCK_AGAIN}`);
        }
        if (state.ability === null) {
            throw new PhoneError("The bootloader did not say whether it allows unlocking, so it might not be "
                + "possible to unlock it again if it failed to start. Do not lock it.");
        }
        if (state.ability !== 1) {
            throw new PhoneError("The phone no longer allows unlocking, so it could not be unlocked again if it "
                + "failed to start. Do not lock it.");
        }
        return state;
    }

    // Resolves to the phone's state when it waits in the bootloader for the lock.
    // testLock: the user ticked the warning, so a test build installs its key too.
    async install(pkg, testLock = false) {
        this.#installed = null;
        this.#product = pkg.record.product;
        const steps = testLock ? pkg.lockSteps : pkg.steps;
        if (!steps) {
            throw new PhoneError("This image set does not carry the public test key, so it cannot be locked.");
        }
        await this.#ui.connect();
        await this.#bootloaderChecks(pkg.record, true);
        await this.#run(pkg, steps);
        return await this.#finish(pkg, steps, testLock);
    }

    async #checkedState() {
        await this.#ui.connect();
        const state = await this.state();
        if (!supported(state.product)) {
            throw new PhoneError(`The phone reports ${state.product ?? "no product"}, which this installer does not `
                + `support. ${DEVICES_PAGE} lists the supported devices.`);
        }
        if (state.userspace === "yes") {
            throw new PhoneError("The phone is in fastbootd. Restart it into Fastboot Mode and start again.");
        }
        return state;
    }

    // Resolves to false when the phone left USB before it answered.
    async #lockCommand(text) {
        this.#ui.log(`fastboot ${text}`);
        try {
            return await this.#restarting(text, this.#seconds.confirm);
        } catch (error) {
            if (error.name === "FastbootError" && error.status === "FAIL") {
                throw new PhoneError(`The bootloader refused: ${error.bootloaderMessage.trim()}`);
            }
            throw error;
        }
    }

    // Resolves to the phone's state once it is back in Fastboot Mode, or to null
    // if it did not come back in time, for example because Android started.
    async unlock(critical) {
        const state = await this.#checkedState();
        if (!critical && state.unlocked === "yes") {
            return state;
        }
        if (critical && state.unlocked !== "yes") {
            throw new PhoneError("Unlock the bootloader first.");
        }
        if (critical && state.critical === null) {
            throw new PhoneError("The bootloader did not report the lock state of the critical partitions.");
        }
        if (critical && state.critical) {
            return state;
        }
        // Without an answer on unlocking, the bootloader decides: it refuses the unlock if it is not allowed.
        if (state.ability !== null && state.ability !== 1) {
            throw new PhoneError(critical
                ? "The phone no longer allows unlocking. This happens when Android starts after the first unlock."
                : "The phone does not allow unlocking. Turn on OEM unlocking in Developer options and start again.");
        }
        await this.#lockCommand(critical ? "flashing unlock_critical" : "flashing unlock");
        const back = await this.#ui.reconnect("Confirm on the phone: choose to unlock with the volume buttons and "
            + `press Power. It erases all data and restarts. ${bootHint(state.product)}, so that it returns to `
            + "Fastboot Mode before Android starts.", this.#seconds.confirm, this.#seconds.back);
        if (back === false) {
            throw new PhoneError("The phone did not restart, so the unlock was not confirmed.");
        }
        return back === null ? null : await this.state();
    }

    // The phone left. Whatever restarted it, it may have started Android.
    // Returns the lock this ends the chance for, or null.
    lost(usb) {
        if (this.#installed?.usb !== usb) {
            return null;
        }
        const step = this.#installed.step;
        this.#installed = null;
        return step;
    }

    // Whether the set was installed on this connection and may be locked now.
    lockReady(pkg) {
        return this.#installed !== null && this.#installed.pkg === pkg
            && this.#installed.usb === this.#device.device && this.#device.isConnected;
    }

    // The lock the installed set takes next on this connection: "critical", "bootloader" or null.
    lockStep(pkg) {
        return this.lockReady(pkg) ? this.#installed.step : null;
    }

    #lockStart(pkg, step) {
        if (!lockAllowed(pkg.record, this.#installed?.pkg === pkg && this.#installed.testLock)) {
            throw new PhoneError(pkg.record.notice || "This image set must stay on an unlocked phone.");
        }
        if (this.lockStep(pkg) !== step) {
            throw new PhoneError("Lock only straight after the install, while the phone stays in Fastboot Mode. "
                + "Install again, then lock.");
        }
    }

    // What the phone must report before each lock: the set's product, the
    // bootloader unlocked, its critical lock state, and that it allows unlocking.
    async #lockable(record) {
        const state = await this.state();
        if (state.product !== record.product || state.userspace === "yes" || state.unlocked !== "yes") {
            throw new PhoneError("The phone is not in Fastboot Mode with an unlocked bootloader. Install again, "
                + "then lock.");
        }
        if (state.critical === null) {
            throw new PhoneError("The bootloader did not report its lock state.");
        }
        if (state.ability === null) {
            throw new PhoneError("The bootloader did not say whether it allows unlocking, so it might not be "
                + "possible to unlock it again if it failed to start. Do not lock it.");
        }
        if (state.ability !== 1) {
            throw new PhoneError("The phone does not allow unlocking, so it could not be unlocked again if it "
                + "failed to start. Do not lock it.");
        }
        return state;
    }

    // The first of the stock relock order's two locks. Android must not start
    // between them, so the phone has to come back to the bootloader. The
    // request in the set's misc.img makes the recovery restart into the
    // bootloader after its wipe, with no keys held. If the phone does not come
    // back, for example because Android started, the bootloader stays
    // unlocked. Resolves to the phone's state once it is back.
    async lockCritical(pkg) {
        this.#lockStart(pkg, "critical");
        const record = pkg.record;
        const testLock = this.#installed.testLock;
        const state = await this.#lockable(record);
        // One lock per install, also when this one is refused or not confirmed.
        this.#installed = null;
        if (state.critical) {
            await this.#lockCommand("flashing lock_critical");
            const back = await this.#ui.reconnect(`${CONFIRM_LOCK} It erases all data and comes back to `
                + "Fastboot Mode by itself. Android must not start before the bootloader is locked.", this.#seconds.confirm, this.#seconds.wipe);
            if (back !== true) {
                throw new PhoneError((back === false
                    ? "The phone did not restart, so the lock of the critical partitions was not confirmed."
                    : "The phone did not return to Fastboot Mode in time, or it started Android.")
                    + ` The installer did not lock the bootloader. ${restartHint(record.product)} Then install `
                    + "again and lock straight after.");
            }
        }
        const after = await this.#lockable(record);
        if (after.critical) {
            throw new PhoneError("The critical partitions are still unlocked, so the installer did not lock the "
                + "bootloader. Install again, then lock.");
        }
        this.#installed = { pkg, usb: this.#device.device, step: "bootloader", testLock };
        return after;
    }

    // The last lock, once the critical partitions are locked. The phone then
    // erases itself and starts the OS, as after GrapheneOS's installer. The
    // warning screen at each start shows whether the bootloader is locked.
    async lock(pkg) {
        this.#lockStart(pkg, "bootloader");
        const state = await this.#lockable(pkg.record);
        if (state.critical) {
            throw new PhoneError("The critical partitions are unlocked. Install again, then lock.");
        }
        this.#installed = null;
        const answered = await this.#lockCommand("flashing lock");
        const left = await this.#ui.leave(`${CONFIRM_LOCK} It erases all data and starts DiamaneOS.`,
            this.#seconds.confirm);
        if (!left) {
            throw new PhoneError("The phone did not restart, so the lock was not confirmed. The bootloader stays "
                + "unlocked. To lock it, install again and lock straight after.");
        }
        // Nothing can check the phone after this lock, so a lost answer leaves it open.
        if (!answered) {
            throw new PhoneError("The phone left USB before it answered, so the installer cannot tell whether the "
                + "lock was confirmed. The warning screen at each start shows it: yellow means the bootloader is "
                + "locked, orange means it is still unlocked.");
        }
    }
}

// @license-end
