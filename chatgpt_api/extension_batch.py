"""Durable, fail-closed batch feeder for the native image queue."""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import re
import stat
import threading
import time
import uuid
from pathlib import Path


COMPOSER_TRANSITION_ERRORS = {
    "ChatGPT composer unavailable. Nothing was submitted.",
    "Existing conversation preserved; inspect its job result instead of submitting again",
    "Select native Create image in a normal fresh chat first. Plain chat and temporary chat are not image mode.",
}
AUTO_PREPARABLE_ERRORS = {
    "Select native Create image in a normal fresh chat first. Plain chat and temporary chat are not image mode.",
}
COMPOSER_TRANSITION_TIMEOUT = 90
SAFETY_CATEGORIES = {"verification", "restriction", "rate_limit", "access"}
IN_FLIGHT_ERROR_GRACE = 120


def can_auto_prepare_tab(tab_ready: bool, tab_idle: bool | None, tab_error: str) -> bool:
    """Return True when the paired tab is ready or an idle plain chat that worker.js can auto-prepare."""
    return bool((tab_ready and not tab_error) or (tab_idle is True and tab_error in AUTO_PREPARABLE_ERRORS))


def classify_tab_error(error: str) -> str:
    """Classify a paired tab error string into a bounded diagnostic category."""
    if not error:
        return "none"
    if error == "Content worker already running":
        return "busy"
    lower = error.lower()
    if any(x in lower for x in ("captcha", "verification")):
        return "verification"
    if any(x in lower for x in ("restriction", "restricted")):
        return "restriction"
    if "429" in lower or "quota" in lower:
        return "rate_limit"
    if any(x in lower for x in ("403", "sign in", "sign-in", "login")):
        return "access"
    if error.startswith("Native tab inspection failed:"):
        return "receiver"
    if error in COMPOSER_TRANSITION_ERRORS:
        return "composer_transition"
    return "other"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def durable_write(path, data, *, exclusive=False):
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    fd = os.open(path, flags | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "wb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_json(path, obj):
    temporary = path.with_name(path.name + ".tmp")
    durable_write(temporary, json.dumps(obj, sort_keys=True).encode())
    os.replace(temporary, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def real_directory(value):
    path = Path(value)
    if not path.is_absolute() or not path.is_dir() or path.resolve() != path:
        raise ValueError("destination must be an existing absolute directory without symlinks")
    return path


def read_regular(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError("source must be a regular non-symlink file")
        return source.read()


def audit_run(root, items):
    """Bind items to the owner's registry and both existing attempt ledgers."""
    registry = json.loads(read_regular(root / "prompts.json"))
    if not isinstance(registry, list):
        raise ValueError("invalid prompt registry")
    prompts = {}
    for row in registry:
        if not isinstance(row, dict) or not isinstance(row.get("scenario_id"), str) or not isinstance(row.get("prompt"), str):
            raise ValueError("invalid prompt registry row")
        sid = row["scenario_id"]
        if sid in prompts:
            raise ValueError("duplicate registry scenario")
        prompts[sid] = row["prompt"]
    ledger = csv.DictReader(io.StringIO(read_regular(root / "generation_log.tsv").decode()), delimiter="\t")
    if not ledger.fieldnames or "scenario_id" not in ledger.fieldnames:
        raise ValueError("invalid generation ledger")
    attempted = set()
    for row in ledger:
        sid = row.get("scenario_id")
        if not sid or sid not in prompts:
            raise ValueError("invalid generation ledger scenario")
        attempted.add(sid)
    marks = real_directory(str(root / "receipts"))
    for marker in marks.glob("*-attempt.json"):
        if marker.is_symlink() or not marker.is_file():
            raise ValueError("invalid attempt marker")
        sid = marker.name[:-len("-attempt.json")]
        if sid not in prompts:
            raise ValueError("unknown attempt marker")
        attempted.add(sid)
    for item in items:
        sid = item["scenario_id"]
        if sid not in prompts or item["prompt"] != prompts[sid]:
            raise ValueError("item differs from approved prompt registry")
        if sid in attempted:
            raise ValueError("scenario already attempted")


def validated_job_image(queue, job):
    root = queue.root / job["job_id"]
    if root.is_symlink() or not root.is_dir():
        raise ValueError("invalid job directory")
    path = Path(job["image_path"])
    if not path.is_absolute() or path.parent != root or path.suffix.lower() not in {".png", ".jpg", ".webp"}:
        raise ValueError("image outside exact job directory")
    return path, read_regular(path)


class BatchFeeder:
    def __init__(self, queue):
        self.queue = queue
        self.root = queue.root / "batches"
        self.root.mkdir(mode=0o700, exist_ok=True)
        self.batches = {}
        self.waiting_for_heartbeat = set()
        self.composer_deadlines = {}
        self._wake = threading.Event()
        for path in self.root.glob("*.json"):
            try:
                record = json.loads(path.read_text())
                if record.get("state") == "running":
                    if self._restart_safe(record):
                        self.waiting_for_heartbeat.add(record["batch_id"])
                    else:
                        record.update(state="stopped", stop_reason="server restarted; inspect reserved work before proceeding")
                        atomic_json(path, record)
                self.batches[record["batch_id"]] = record
            except (ValueError, KeyError, OSError):
                raise ValueError("invalid batch record; refusing to start feeder")
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _restart_safe(self, record):
        """Resume only durable work proven unsent, or a verified completed result."""
        try:
            dest, marks = real_directory(record["destination"]), real_directory(record["attempts"])
        except (OSError, ValueError):
            return False
        if not any(dest == root / "raw" and marks == root / "receipts" for root in self.queue.batch_allowed_runs):
            return False
        reserved = [p for p in record["progress"] if p["state"] == "reserved"]
        if len(reserved) > 1 or any(p["state"] not in {"untouched", "reserved", "saved"} for p in record["progress"]):
            return False
        jobs = {j["job_id"]: j for j in self.queue.jobs.values() if j.get("batch_id") == record["batch_id"]}
        for progress in record["progress"]:
            if progress["state"] == "untouched":
                continue
            job = jobs.pop(progress["job_id"], None)
            if not job:
                return False
            if (progress["state"] == "reserved" and job.get("state") == "queued"
                    and job.get("phase") == "prepared" and not job.get("delivered")):
                continue
            if (job.get("state") != "complete" or job.get("cleanup_status") not in {"not_requested", "deleted", "preserved"}
                    or job.get("delete_failed") or job.get("previous_cleanup_status") == "timeout_delete_failed"):
                return False
            try:
                _, raw = validated_job_image(self.queue, job)
                if digest(raw) != job.get("sha256"):
                    return False
                if progress["state"] == "saved":
                    target = Path(progress["image_path"])
                    if (target.parent != real_directory(record["destination"]) or target.stem != progress["scenario_id"]
                            or progress.get("sha256") != job["sha256"] or digest(read_regular(target)) != job["sha256"]):
                        return False
            except (OSError, ValueError, KeyError):
                return False
        return not jobs  # Untracked work is never permission to generate again.

    def _save(self, record):
        atomic_json(self.root / (record["batch_id"] + ".json"), record)

    def start(self, batch_id, items, destination, attempts):
        if not isinstance(batch_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", batch_id):
            raise ValueError("invalid batch ID")
        dest, marks = real_directory(destination), real_directory(attempts)
        roots = [root for root in self.queue.batch_allowed_runs if dest == root / "raw" and marks == root / "receipts"]
        if len(roots) != 1:
            raise ValueError("run directories are not explicitly allowed")
        run_root = roots[0]
        if not isinstance(items, list) or not 1 <= len(items) <= 500:
            raise ValueError("invalid batch items")
        frozen, ids, hashes = [], set(), set()
        for item in items:
            if not isinstance(item, dict) or set(item) != {"scenario_id", "prompt", "prompt_sha256"}:
                raise ValueError("invalid batch item")
            sid, prompt, h = item["scenario_id"], item["prompt"], item["prompt_sha256"]
            if not isinstance(sid, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,100}", sid):
                raise ValueError("invalid scenario ID")
            if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 16000 or digest(prompt.encode()) != h:
                raise ValueError("prompt hash mismatch")
            if sid in ids or h in hashes:
                raise ValueError("duplicate scenario or prompt")
            ids.add(sid); hashes.add(h)
            frozen.append(dict(item))
        manifest = {"batch_id": batch_id, "items": frozen, "destination": str(dest), "attempts": str(marks)}
        identity = digest(json.dumps(manifest, sort_keys=True).encode())
        with self.queue.lock:
            if batch_id in self.batches:
                record = self.batches[batch_id]
                if record["manifest_hash"] != identity:
                    raise ValueError("batch ID already used with different manifest")
                return self.status(batch_id)
            if any(b["state"] == "running" for b in self.batches.values()):
                raise ValueError("another batch is running")
            if self.queue.halted_job or any(j.get("state") not in {"complete", "failed", "interrupted"} for j in self.queue.jobs.values()):
                raise ValueError("queue is not idle")
            audit_run(run_root, frozen)
            for sid in ids:
                if (marks / (sid + "-attempt.json")).exists() or any(dest.glob(sid + ".*")):
                    raise ValueError("scenario already attempted or output exists")
            record = {**manifest, "manifest_hash": identity, "state": "running", "stop_reason": None,
                      "progress": [{"scenario_id": x["scenario_id"], "state": "untouched"} for x in frozen]}
            self._save(record)
            self.batches[batch_id] = record
            return self.status(batch_id)

    def status(self, batch_id):
        with self.queue.lock:
            if batch_id not in self.batches:
                raise ValueError("unknown batch")
            r = self.batches[batch_id]
            return {k: r[k] for k in ("batch_id", "manifest_hash", "state", "stop_reason", "progress")} | {k: r[k] for k in ("stop_detail", "previous_stop_reason") if k in r}

    def latest_summary(self):
        with self.queue.lock:
            if not self.batches:
                return None
            running = [b for b in self.batches.values() if b.get("state") == "running"]
            if running:
                r = running[0]
            else:
                def _mtime(rec):
                    p = self.root / (rec["batch_id"] + ".json")
                    try:
                        return p.stat().st_mtime_ns
                    except OSError:
                        return 0
                r = max(self.batches.values(), key=_mtime)
            progress = r.get("progress") or []
            counts = {s: sum(p.get("state") == s for p in progress) for s in ("saved", "reserved", "untouched")}
            category = (r.get("stop_detail") or {}).get("tab_error_class")
            can_resume = bool(
                r.get("state") == "stopped" and counts["untouched"] > 0 and category not in SAFETY_CATEGORIES
                and not self.queue.halted_job
            )
            return {
                "batch_id": r["batch_id"],
                "state": r["state"],
                "total": len(progress),
                **counts,
                "stop_reason": r.get("stop_reason"),
                "stop_detail": r.get("stop_detail"),
                "can_resume": can_resume,
            }

    def stop_batch(self, batch_id):
        with self.queue.lock:
            record = self.batches.get(batch_id)
            if not record:
                raise ValueError("unknown batch")
            if record["state"] != "running":
                raise ValueError("batch is not running")
            self._stop(record, "paused by owner from extension console")
        return self.latest_summary()

    def resume_untouched(self, batch_id):
        with self.queue.lock:
            record = self.batches.get(batch_id)
            if not record:
                raise ValueError("unknown batch")
            if record["state"] != "stopped":
                raise ValueError("only a stopped batch can be resumed")
            category = (record.get("stop_detail") or {}).get("tab_error_class")
            if category in SAFETY_CATEGORIES:
                raise ValueError("cannot resume after a safety stop; inspect ChatGPT first")
            if any(b["state"] == "running" for b in self.batches.values()):
                raise ValueError("another batch is running")
            if self.queue.halted_job:
                # A halted job may already have reached ChatGPT. Only resolve(inspected_chatgpt=True) clears it.
                raise ValueError("queue is halted; inspect ChatGPT and resolve the halted job before resuming")
            if any(j.get("state") not in {"complete", "failed", "interrupted"} for j in self.queue.jobs.values()):
                raise ValueError("queue is not idle")
            dest, marks = real_directory(record["destination"]), real_directory(record["attempts"])
            prog = {p["scenario_id"]: p["state"] for p in record["progress"]}
            remaining = [
                dict(item) for item in record["items"]
                if prog.get(item["scenario_id"]) == "untouched"
                and not (marks / (item["scenario_id"] + "-attempt.json")).exists()
                and not any(dest.glob(item["scenario_id"] + ".*"))
            ]
            if not remaining:
                record.update(state="complete", stop_reason=None)
                self._save(record)
                return self.latest_summary()
            base = re.sub(r"-r[0-9]+$", "", batch_id)[:70]
            seq = 1
            while f"{base}-r{seq}" in self.batches:
                seq += 1
            new_id = f"{base}-r{seq}"
        self.start(new_id, remaining, record["destination"], record["attempts"])
        self.wake()
        return self.latest_summary()

    def reconcile(self, batch_id, scenario_id, job_id, sha256):
        """Save only the original completed reservation; never resume or submit work."""
        if not isinstance(batch_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", batch_id):
            raise ValueError("invalid batch ID")
        if not isinstance(scenario_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,100}", scenario_id):
            raise ValueError("invalid scenario ID")
        if not isinstance(job_id, str) or not re.fullmatch(r"[a-f0-9]{32}", job_id):
            raise ValueError("invalid job ID")
        with self.queue.lock:
            record = self.batches.get(batch_id)
            if not record or record["state"] not in {"stopped", "complete"}:
                raise ValueError("reconciliation requires a stopped or completed batch")
            manifest = {key: record[key] for key in ("batch_id", "items", "destination", "attempts")}
            if record["batch_id"] != batch_id or digest(json.dumps(manifest, sort_keys=True).encode()) != record.get("manifest_hash"):
                raise ValueError("batch manifest hash mismatch")
            if not isinstance(sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
                raise ValueError("invalid expected image hash")
            dest, marks = real_directory(record["destination"]), real_directory(record["attempts"])
            if not any(dest == root / "raw" and marks == root / "receipts" for root in self.queue.batch_allowed_runs):
                raise ValueError("run directories are not explicitly allowed")
            matches = [p for p in record["progress"] if p["scenario_id"] == scenario_id]
            if (len(matches) != 1 or matches[0].get("job_id") != job_id
                    or matches[0]["state"] not in {"reserved", "saved"}):
                raise ValueError("job is not the exact batch reservation")
            progress = matches[0]
            item = next(x for x in record["items"] if x["scenario_id"] == scenario_id)
            job = self.queue.jobs.get(job_id)
            if (not job or job.get("batch_id") != batch_id or job.get("state") != "complete"
                    or job.get("prompt") != item["prompt"] or digest(job["prompt"].encode()) != item["prompt_sha256"]
                    or job.get("sha256") != sha256):
                raise ValueError("completed job identity or image hash mismatch")
            if job.get("cleanup_status") not in {"not_requested", "deleted", "preserved", "failed", "pending"}:
                raise ValueError("job cleanup is unresolved; inspect before reconciliation")
            marker = json.loads(read_regular(marks / (scenario_id + "-attempt.json")))
            if not isinstance(marker, dict) or any(marker.get(key) != value for key, value in {**item, "batch_id": batch_id, "job_id": job_id}.items()):
                raise ValueError("attempt marker differs from batch reservation")
            src, raw = validated_job_image(self.queue, job)
            target = dest / (scenario_id + src.suffix)
            if target.parent != dest:
                raise ValueError("output outside exact batch destination")
            if digest(raw) != sha256:
                raise ValueError("saved image hash mismatch")
            if any(path != target for path in dest.glob(scenario_id + ".*")):
                raise ValueError("conflicting scenario output exists")
            if progress["state"] == "saved" and (progress.get("image_path") != str(target) or progress.get("sha256") != sha256):
                raise ValueError("saved reservation differs from verified output")
            self.save_result(record, progress, job, allow_existing=True)
            if job.get("cleanup_status") == "failed":
                job.setdefault("previous_cleanup_status", "failed")
                job["cleanup_status"] = "preserved"
                self.queue._save(job)
            if len(record["progress"]) == 1 and self._restart_safe(record):
                if record.get("stop_reason"):
                    record.setdefault("previous_stop_reason", record["stop_reason"])
                record.update(state="complete", stop_reason=None)
                self._save(record)
            return self.status(batch_id)

    def _stop(self, record, message):
        self.composer_deadlines.pop(record["batch_id"], None)
        status = self.queue.status()
        running = next((p for p in record["progress"] if p["state"] == "reserved"), None)
        job = self.queue.jobs.get(running["job_id"]) if running else None
        error = status.get("tab_error") or ""
        receiver = (status.get("extension_diagnostics") or {}).get("receiver_error")
        allowed_receivers = {"", "unreported", "tab_missing", "wrong_origin", "invalid_reply",
                             "unavailable", "no_receiver", "port_closed", "message_failed"}
        # The live tab error can clear before this read, so also classify the job's own error.
        # A safety cause from either source must survive, or Resume could skip it.
        category = classify_tab_error(error)
        if category not in SAFETY_CATEGORIES and job:
            job_category = classify_tab_error(str(job.get("error") or ""))
            if job_category in SAFETY_CATEGORIES:
                category = job_category
        phase = job.get("phase") if job else "none"
        allowed_phases = {"none", "prepared", "submit_attempted", "remote_started", "result_captured", "completed"}
        detail = {"online": bool(status["extension_online"]), "tab_error_class": category,
                  "receiver_reason": receiver if receiver in allowed_receivers else "other",
                  "owned_job_phase": phase if phase in allowed_phases else "other"}
        record.update(state="stopped", stop_reason=message[:300], stop_detail=detail, stop_tab_error=error[:300])
        self._save(record)

    def save_result(self, record, running, job, *, allow_existing=False):
        src, raw = validated_job_image(self.queue, job)
        if digest(raw) != job["sha256"]:
            raise ValueError("saved image hash mismatch")
        scenario_id = running["scenario_id"]
        if not isinstance(scenario_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,100}", scenario_id):
            raise ValueError("invalid scenario ID")
        destination = real_directory(record["destination"])
        target = destination / (scenario_id + src.suffix)
        if target.parent != destination:
            raise ValueError("output outside exact batch destination")
        try:
            durable_write(target, raw, exclusive=True)
        except FileExistsError:
            if not allow_existing:
                raise
        if digest(read_regular(target)) != job["sha256"]:
            raise ValueError("copied image hash mismatch")
        running.update(state="saved", image_path=str(target), sha256=job["sha256"])
        self._save(record)

    def tick(self, record):
        with self.queue.lock:
            if record["state"] != "running":
                return
            q = self.queue
            if q.halted_job:
                self._stop(record, "queue halted; inspect original job")
                return
            status = q.status()
            running = next((p for p in record["progress"] if p["state"] == "reserved"), None)
            job = q.jobs.get(running["job_id"]) if running else None
            error = status.get("tab_error") or ""
            benign_busy = error == "Content worker already running"
            auto_preparable = error in AUTO_PREPARABLE_ERRORS and status.get("tab_idle") is True
            batch_id = record["batch_id"]
            category = classify_tab_error(error)
            if error and category in SAFETY_CATEGORIES:
                self._stop(record, "paired tab reports a safety stop; inspect before resuming")
                return
            if (not running and error in {"", "Native tab inspection failed: tab_missing"}
                    and (not status["extension_online"] or error)
                    and not any(j.get("batch_id") == record["batch_id"] and
                                j.get("cleanup_status") in {"pending", "confirmation_required", "failed"}
                                for j in q.jobs.values())):
                return  # No delivery to recover. Wait for the paired worker to return.
            if status["extension_online"] and (not error or auto_preparable):
                self.composer_deadlines.pop(batch_id, None)
            if batch_id in self.waiting_for_heartbeat:
                if not (q.client or {}).get("heartbeat_received"):
                    return
                self.waiting_for_heartbeat.discard(batch_id)
            if not status["extension_online"]:
                self._stop(record, "paired tab offline or reports an error; inspect before resuming")
                return
            in_flight = bool(running and job and job["state"] in {"queued", "claimed"})
            if error and not benign_busy and in_flight and not auto_preparable:
                # An in-flight job's own outcome decides success or failure; tolerate transient probe errors up to job timeout + grace.
                now = time.monotonic()
                job_timeout = job.get("generation_timeout_seconds") or 600
                deadline = self.composer_deadlines.setdefault(batch_id, now + job_timeout + IN_FLIGHT_ERROR_GRACE)
                if now < deadline:
                    return
                self._stop(record, "paired tab error persisted past job timeout; inspect before resuming")
                return
            if running:
                if not job:
                    self._stop(record, "reserved job missing; delivery is uncertain")
                    return
                if job["state"] in {"queued", "claimed"}:
                    return
                if job["state"] != "complete" or not job.get("image_path") or not job.get("sha256"):
                    self._stop(record, "job failed or interrupted; inspect before resuming")
                    return
                self.save_result(record, running, job)
            if error and not benign_busy and not auto_preparable:
                # Between jobs (or during post-result transition), wait up to 90 s for the composer to settle.
                now = time.monotonic()
                deadline = self.composer_deadlines.get(batch_id)
                if deadline is None or deadline > now + COMPOSER_TRANSITION_TIMEOUT:
                    deadline = now + COMPOSER_TRANSITION_TIMEOUT
                    self.composer_deadlines[batch_id] = deadline
                if now < deadline:
                    return
                self._stop(record, "image composer did not become ready after transition; inspect before resuming")
                return
            batch_jobs = [j for j in q.jobs.values() if j.get("batch_id") == record["batch_id"]]
            if any(j.get("cleanup_status") == "failed" for j in batch_jobs):
                self._stop(record, "saved-chat cleanup failed; inspect before continuing")
                return
            if any(j.get("cleanup_status") in {"pending", "confirmation_required"} for j in batch_jobs):
                return
            pending = next((p for p in record["progress"] if p["state"] == "untouched"), None)
            if not pending:
                record["state"] = "complete"
                self._save(record)
                return
            if any(j.get("state") not in {"complete", "failed", "interrupted", "waiting_for_batch"} for j in q.jobs.values()):
                return
            if benign_busy or (not status["tab_ready"] and not auto_preparable):
                return  # Wait for a fresh ready heartbeat before reserving another job.
            item = next(x for x in record["items"] if x["scenario_id"] == pending["scenario_id"])
            audit_run(Path(record["destination"]).parent, [item])
            jid = uuid.uuid4().hex
            pending.update(state="reserved", job_id=jid)
            self._save(record)
            marker = real_directory(record["attempts"]) / (pending["scenario_id"] + "-attempt.json")
            durable_write(marker, json.dumps({**item, "state": "attempt_marker_written", "batch_id": record["batch_id"], "job_id": jid}).encode(), exclusive=True)
            q.submit(item["prompt"], "Create image", _batch_job_id=jid, _batch_id=record["batch_id"])

    def wake(self):
        self._wake.set()

    def tick_running(self):
        for record in list(self.batches.values()):
            if record.get("state") != "running":
                continue
            try:
                self.tick(record)
            except Exception:
                with self.queue.lock:
                    try:
                        self._stop(record, "batch I/O or queue error; inspect reserved item")
                    except Exception:
                        record.update(state="stopped", stop_reason="batch persistence error; inspect reserved item")

    def _run(self):
        while True:
            self._wake.wait(timeout=1.0)
            self._wake.clear()
            self.tick_running()
