import hashlib
import json
import time
from pathlib import Path

import pytest
from chatgpt_api.extension_bridge import ExtensionQueue

CLIENT = "123e4567-e89b-12d3-a456-426614174000"


def item(sid):
    prompt = "prompt " + sid
    return {"scenario_id": sid, "prompt": prompt, "prompt_sha256": hashlib.sha256(prompt.encode()).hexdigest()}


@pytest.fixture
def setup(tmp_path):
    dest, marks = tmp_path / "raw", tmp_path / "receipts"
    dest.mkdir(); marks.mkdir()
    (tmp_path / "prompts.json").write_text(json.dumps([item(x) for x in ["a", "b", "old", "z", "different"]]))
    (tmp_path / "generation_log.tsv").write_text("scenario_id\tstatus\n")
    q = ExtensionQueue(tmp_path / "queue", "test", batch_allowed_runs=[tmp_path])
    q.pair(CLIENT, "test", "Create image", input_protocol=3, tab_id=7)
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    return q, dest, marks


def start(q, dest, marks, items=None):
    return q.batch_start("batch1", items or [item("a"), item("b")], str(dest), str(marks))


def test_manifest_idempotency_and_attempt_collision(setup):
    q, dest, marks = setup
    (marks / "old-attempt.json").write_text("{}")
    with pytest.raises(ValueError, match="already attempted"):
        start(q, dest, marks, [item("old")])
    first = start(q, dest, marks)
    assert start(q, dest, marks)["manifest_hash"] == first["manifest_hash"]
    with pytest.raises(ValueError, match="different manifest"):
        start(q, dest, marks, [item("different")])
    with pytest.raises(ValueError, match="duplicate"):
        start(q, dest, marks, [item("z"), item("z")])


def test_one_job_marker_before_queue_and_fail_stops(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    entry = record["progress"][0]
    assert entry["state"] == "reserved"
    assert json.loads((marks / "a-attempt.json").read_text())["job_id"] == entry["job_id"]
    assert len(q.jobs) == 1
    claimed = q.claim(CLIENT)
    q.result(CLIENT, claimed["job_id"], error="CAPTCHA")
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["progress"][1]["state"] == "untouched"
    assert len(q.jobs) == 1


@pytest.mark.parametrize("phase", ["prepared", "submit_attempted"])
def test_restart_never_replays_claimed_job(setup, phase):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    assert q.claim(CLIENT)["job_id"] == jid
    if phase == "submit_attempted":
        q.phase(CLIENT, jid, phase, 7)
    q2 = ExtensionQueue(q.root, "test")
    assert q2.batch_status("batch1")["state"] == "stopped"
    assert set(q2.jobs) == {jid}
    assert q2.jobs[jid]["state"] == "interrupted"
    if phase == "submit_attempted":
        assert q2.halted_job == jid


def test_timeout_never_deletes_or_replaces(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    q._batch.tick(q._batch.batches["batch1"])
    job = q.claim(CLIENT)
    jid = job["job_id"]
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, "/c/123e4567-e89b-12d3-a456-426614174000")
    q.jobs[jid]["remote_started_at"] = time.time() - 2000
    with pytest.raises(ValueError, match="No deletion"):
        q.timeout(CLIENT, jid, "/c/123e4567-e89b-12d3-a456-426614174000")
    assert q.jobs[jid].get("cleanup_status") != "timeout_delete_pending"
    assert q.halted_job == jid
    assert len(q.jobs) == 1


def test_saved_image_copied_and_next_refilled(setup):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    job = q.claim(CLIENT)
    jid = job["job_id"]
    path = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, path)
    q.phase(CLIENT, jid, "result_captured", 7, path)
    img = Image.new("RGB", (512, 512), "blue")
    buf = io.BytesIO(); img.save(buf, format="PNG")
    q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(), chat_path=path)
    q._batch.tick(record)
    assert record["progress"][0]["state"] == "saved"
    assert hashlib.sha256((dest / "a.png").read_bytes()).hexdigest() == record["progress"][0]["sha256"]
    assert record["progress"][1]["state"] == "reserved"
    assert len(q.jobs) == 2


def test_stopped_batch_cannot_deliver_already_queued_job(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    q._batch._stop(record, "CAPTCHA")
    batch_id = record["progress"][0]["job_id"]
    ordinary = q.submit("ordinary prompt", "Create image")
    assert q.claim(CLIENT)["job_id"] == ordinary["job_id"]
    assert q.jobs[batch_id]["state"] == "interrupted"
    assert q.jobs[batch_id].get("delivered") is not True


def test_stopped_ambiguous_batch_job_is_not_canceled_or_replayed(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    q.jobs[jid]["delivered"] = True
    q._batch._stop(record, "uncertain delivery")
    q.submit("ordinary prompt", "Create image")
    assert q.claim(CLIENT) == {}
    assert q.jobs[jid]["state"] == "queued"
    assert q.jobs[jid]["delivered"] is True


def test_reservation_without_job_is_uncertain_and_never_replayed(setup, monkeypatch):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    def fail(*args, **kwargs):
        raise OSError("synthetic crash before queue receipt")
    monkeypatch.setattr(q, "submit", fail)
    with pytest.raises(OSError):
        q._batch.tick(record)
    assert (marks / "a-attempt.json").exists()
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["progress"][1]["state"] == "untouched"
    assert not q.jobs


def test_default_deny_and_alternate_attempt_directory_rejected(setup, tmp_path):
    q, dest, marks = setup
    other = tmp_path / "other"
    other.mkdir()
    with pytest.raises(ValueError, match="not explicitly allowed"):
        start(q, dest, other)
    q.batch_allowed_runs = frozenset()
    with pytest.raises(ValueError, match="not explicitly allowed"):
        start(q, dest, marks)


def test_changed_prompt_and_ledger_attempt_are_rejected(setup):
    q, dest, marks = setup
    with pytest.raises(ValueError, match="prompt registry"):
        start(q, dest, marks, [dict(item("a"), prompt="changed", prompt_sha256=hashlib.sha256(b"changed").hexdigest())])
    (dest.parent / "generation_log.tsv").write_text("scenario_id\tstatus\na\tuncertain\n")
    with pytest.raises(ValueError, match="already attempted"):
        start(q, dest, marks, [item("a")])


def test_exact_82_excludes_18_attempts(tmp_path):
    dest = tmp_path / "raw"; marks = tmp_path / "receipts"
    dest.mkdir(); marks.mkdir()
    all_items = [item("id%03d" % i) for i in range(100)]
    (tmp_path / "prompts.json").write_text(json.dumps(all_items))
    (tmp_path / "generation_log.tsv").write_text("scenario_id\tstatus\n" + "".join("id%03d\tuncertain\n" % i for i in range(18)))
    for i in range(18):
        (marks / ("id%03d-attempt.json" % i)).write_text("{}")
    q = ExtensionQueue(tmp_path / "queue", "test", batch_allowed_runs=[tmp_path])
    q.pair(CLIENT, "test", "Create image", input_protocol=3, tab_id=7)
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    with pytest.raises(ValueError, match="already attempted"):
        q.batch_start("bad", all_items, str(dest), str(marks))
    result = q.batch_start("good", all_items[18:], str(dest), str(marks))
    assert len(result["progress"]) == 82
    assert {x["scenario_id"] for x in result["progress"]}.isdisjoint({"id%03d" % i for i in range(18)})


def test_job_image_must_be_contained_regular_nonsymlink(setup, tmp_path):
    from chatgpt_api.extension_batch import validated_job_image
    q, _, _ = setup
    jobid = "a" * 32
    directory = q.root / jobid; directory.mkdir()
    outside = tmp_path / "outside.png"; outside.write_bytes(b"synthetic")
    with pytest.raises(ValueError, match="outside"):
        validated_job_image(q, {"job_id": jobid, "image_path": str(outside)})
    link = directory / "image.png"; link.symlink_to(outside)
    with pytest.raises((ValueError, OSError)):
        validated_job_image(q, {"job_id": jobid, "image_path": str(link)})
    link.unlink(); link.write_bytes(b"ok")
    assert validated_job_image(q, {"job_id": jobid, "image_path": str(link)})[1] == b"ok"


def test_symlinked_run_paths_rejected(setup, tmp_path):
    q, dest, marks = setup
    link = tmp_path / "linked"
    link.symlink_to(dest, target_is_directory=True)
    with pytest.raises(ValueError, match="symlinks"):
        start(q, link, marks)
    registry = dest.parent / "prompts.json"
    registry.rename(dest.parent / "real-prompts.json")
    registry.symlink_to(dest.parent / "real-prompts.json")
    with pytest.raises((ValueError, OSError)):
        start(q, dest, marks)


def test_busy_tab_waits_for_current_job_then_copies_before_next_submit(setup):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7)
    q._batch.tick(record)
    assert record["state"] == "running"
    assert len(q.jobs) == 1 and record["progress"][1]["state"] == "untouched"
    q.phase(CLIENT, jid, "result_captured", 7, chat)
    buf = io.BytesIO(); Image.new("RGB", (512, 512), "blue").save(buf, format="PNG")
    q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(), chat_path=chat)
    q._batch.tick(record)
    assert record["progress"][0]["state"] == "saved"
    assert record["progress"][1]["state"] == "untouched"
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    q._batch.tick(record)
    assert record["progress"][1]["state"] == "reserved"
    assert len(q.jobs) == 2


@pytest.mark.parametrize("disconnected", ["offline", "tab_missing"])
def test_idle_batch_waits_for_paired_worker_then_dispatches_once(setup, disconnected):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    if disconnected == "offline":
        q.client["seen"] = time.monotonic() - 100
    else:
        q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7,
                    tab_error="Native tab inspection failed: tab_missing",
                    content_receiver="tab_missing", receiver_error="tab_missing")
    q._batch.tick(record)
    assert record["state"] == "running"
    assert all(item["state"] == "untouched" for item in record["progress"])
    assert not q.jobs and not list(marks.glob("*-attempt.json"))
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    q._batch.tick(record)
    q._batch.tick(record)
    assert record["progress"][0]["state"] == "reserved"
    assert len(q.jobs) == 1 and len(list(marks.glob("*-attempt.json"))) == 1


def test_offline_during_claim_stops_batch(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    q.client["seen"] = time.monotonic() - 100
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["progress"][0]["job_id"] == jid
    assert record["progress"][1]["state"] == "untouched"


def test_content_worker_running_heartbeat_is_benign_only_during_owned_remote_job(setup):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error="Content worker already running")
    q._batch.tick(record)
    assert record["state"] == "running" and len(q.jobs) == 1
    q.phase(CLIENT, jid, "result_captured", 7, chat)
    buf = io.BytesIO(); Image.new("RGB", (512, 512), "blue").save(buf, format="PNG")
    q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(), chat_path=chat)
    q._batch.tick(record)  # The previous busy heartbeat may outlive the result.
    assert record["progress"][0]["state"] == "saved"
    assert record["progress"][1]["state"] == "untouched" and record["state"] == "running"
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7, tab_error="")
    q._batch.tick(record)
    assert record["progress"][1]["state"] == "reserved"


@pytest.mark.parametrize("error,category", [
    ("Owner action required: complete verification", "verification"),
    ("Sign in to continue", "access"), ("HTTP 403", "access"),
    ("HTTP 429", "rate_limit"), ("Account restricted", "restriction"),
])
def test_active_job_real_errors_stop_with_redacted_diagnostic(setup, error, category):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error=error)
    q._batch.tick(record)
    full_status = q.batch_status("batch1")
    snapshot = full_status["stop_detail"]
    assert record["state"] == "stopped" and snapshot["tab_error_class"] == category
    assert snapshot["owned_job_phase"] == "remote_started" and error not in str(full_status)
    assert record["stop_tab_error"] == error
    assert record["progress"][1]["state"] == "untouched"


@pytest.mark.parametrize("recovers", [True, False])
def test_known_composer_transition_waits_for_original_result_without_resubmitting(setup, recovers):
    import base64
    import io
    from PIL import Image

    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7,
                tab_error="Existing conversation preserved; inspect its job result instead of submitting again")
    q._batch.tick(record)
    assert record["state"] == "running"
    assert set(q.jobs) == {jid}
    assert record["progress"][1]["state"] == "untouched"
    if recovers:
        buf = io.BytesIO()
        Image.new("RGB", (512, 512), "blue").save(buf, format="PNG")
        q.phase(CLIENT, jid, "result_captured", 7, chat)
        q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(), chat_path=chat)
        q._batch.tick(record)
        assert set(q.jobs) == {jid}
        q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
        q._batch.tick(record)
        assert record["progress"][0]["state"] == "saved"
        assert record["progress"][1]["state"] == "reserved"
        assert record["progress"][1]["job_id"] != jid
    else:
        q._batch.composer_deadlines["batch1"] = 0
        q._batch.tick(record)
        assert record["state"] == "stopped"
        assert record["stop_detail"]["tab_error_class"] == "composer_transition"
        assert set(q.jobs) == {jid}


def test_exact_busy_string_waits_without_submitting(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    q.claim(CLIENT)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error="Content worker already running")
    q._batch.tick(record)
    assert record["state"] == "running" and len(q.jobs) == 1


@pytest.mark.parametrize("cleanup_status", ["deleted", "preserved"])
def test_auto_cleanup_waits_for_hash_verified_batch_copy_and_cleanup_before_next(setup, cleanup_status):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    q.auto_delete_saved_chats = True
    start(q, dest, marks)
    record = q._batch.batches['batch1']
    q._batch.tick(record)
    job = q.claim(CLIENT)
    assert job['auto_delete_saved_chat'] is True
    jid = job['job_id']; chat = '/c/123e4567-e89b-12d3-a456-426614174000'
    for phase in ('submit_attempted', 'remote_started', 'result_captured'):
        q.phase(CLIENT, jid, phase, 7, '' if phase == 'submit_attempted' else chat)
    buf = io.BytesIO(); Image.new('RGB', (512, 512), 'blue').save(buf, format='PNG')
    saved = q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(),
                     cleanup_pending=True, chat_path=chat)
    assert saved['cleanup_status'] == 'pending'
    assert hashlib.sha256((dest / 'a.png').read_bytes()).hexdigest() == saved['sha256']
    assert record['progress'][0]['state'] == 'saved'
    q._batch.tick(record)
    assert record['progress'][1]['state'] == 'untouched'
    if cleanup_status == "deleted":
        q.cleanup(CLIENT, jid, 'confirmation_required')
        assert q.claim_delete_confirmation(CLIENT, jid) == {'confirmed': True}
        q.cleanup(CLIENT, jid, 'deleted')
    else:
        q.cleanup(CLIENT, jid, 'preserved', 'Chat changed after generation; nothing was deleted')
    q._batch.tick(record)
    assert record['progress'][1]['state'] == 'reserved'


def test_batch_copy_failure_preserves_chat_and_stops(setup, monkeypatch):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    q.auto_delete_saved_chats = True
    start(q, dest, marks); record = q._batch.batches['batch1']; q._batch.tick(record)
    jid = q.claim(CLIENT)['job_id']; chat = '/c/123e4567-e89b-12d3-a456-426614174000'
    for phase in ('submit_attempted', 'remote_started', 'result_captured'):
        q.phase(CLIENT, jid, phase, 7, '' if phase == 'submit_attempted' else chat)
    def failed_copy(*args): raise OSError('synthetic copy failure')
    monkeypatch.setattr(q._batch, 'save_result', failed_copy)
    buf = io.BytesIO(); Image.new('RGB', (512, 512), 'blue').save(buf, format='PNG')
    saved = q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(),
                     cleanup_pending=True, chat_path=chat)
    assert saved['cleanup_status'] == 'failed' and record['state'] == 'stopped'
    assert record['progress'][1]['state'] == 'untouched'
    assert Path(saved['image_path']).is_file()


def test_result_after_tab_error_stop_still_copies_exact_reserved_output(setup):
    import base64
    import io
    from PIL import Image
    q, dest, marks = setup
    q.auto_delete_saved_chats = True
    start(q, dest, marks)
    record = q._batch.batches['batch1']
    q._batch.tick(record)
    jid = q.claim(CLIENT)['job_id']
    chat = '/c/123e4567-e89b-12d3-a456-426614174000'
    for phase in ('submit_attempted', 'remote_started', 'result_captured'):
        q.phase(CLIENT, jid, phase, 7, '' if phase == 'submit_attempted' else chat)
    q.heartbeat(CLIENT, 'test', tab_ready=False, tab_id=7, tab_error='transient receiver error')
    q._batch.tick(record)
    q._batch.composer_deadlines['batch1'] = 0
    q._batch.tick(record)
    assert record['state'] == 'stopped'

    buf = io.BytesIO(); Image.new('RGB', (512, 512), 'blue').save(buf, format='PNG')
    saved = q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(),
                     cleanup_pending=True, chat_path=chat)

    assert saved['cleanup_status'] == 'pending'
    assert record['state'] == 'stopped'
    assert record['progress'][0]['state'] == 'saved'
    assert record['progress'][0]['sha256'] == saved['sha256']
    assert hashlib.sha256((dest / 'a.png').read_bytes()).hexdigest() == saved['sha256']
    assert record['progress'][1]['state'] == 'untouched'
    assert len(q.jobs) == 1  # A STOP does not dispatch the next prompt.


def test_auto_cleanup_rejects_unbound_chat_before_any_output_or_delete(tmp_path):
    q = ExtensionQueue(tmp_path / 'queue', 'test', auto_delete_saved_chats=True)
    q.pair(CLIENT, 'test', 'Create image')
    job = q.submit('synthetic prompt', 'Create image')
    q.claim(CLIENT)
    with pytest.raises(ValueError, match='exact bound job'):
        q.result(CLIENT, job['job_id'], image_base64='ignored', cleanup_pending=True,
                 chat_path='/c/123e4567-e89b-12d3-a456-426614174000')
    assert q.jobs[job['job_id']]['state'] == 'claimed'
    assert not (q.root / job['job_id'] / 'image.png').exists()


def test_restart_untouched_batch_waits_for_fresh_heartbeat(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    record = q2._batch.batches["batch1"]
    q2._batch.tick(record)
    assert record["state"] == "running" and not q2.jobs
    q2.pair(CLIENT, "test", input_protocol=3, tab_id=7, automatic=True)
    q2._batch.tick(record)
    assert not q2.jobs
    q2.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    q2._batch.tick(record)
    assert len(q2.jobs) == 1 and record["progress"][0]["state"] == "reserved"


def test_restart_queued_batch_preserves_exact_job_and_marker(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    q._batch.tick(q._batch.batches["batch1"])
    jid = q.batch_status("batch1")["progress"][0]["job_id"]
    marker = (marks / "a-attempt.json").read_bytes()
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    record = q2._batch.batches["batch1"]
    q2._batch.tick(record)
    assert record["state"] == "running" and q2.jobs[jid]["state"] == "queued"
    q2.pair(CLIENT, "test", input_protocol=3, tab_id=7, automatic=True)
    assert q2.claim(CLIENT) == {}
    q2._batch.tick(record)
    assert record["state"] == "running"
    q2.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    q2._batch.tick(record)
    assert q2.claim(CLIENT)["job_id"] == jid
    assert q2.claim(CLIENT) == {}
    assert set(q2.jobs) == {jid} and (marks / "a-attempt.json").read_bytes() == marker


@pytest.mark.parametrize("unsafe", ["missing", "delivered", "cleanup_pending", "cleanup_failed"])
def test_restart_uncertain_batch_stays_stopped(setup, unsafe):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    job = q.jobs[jid]
    if unsafe == "missing":
        (q.root / jid / "state.json").unlink()
    elif unsafe == "delivered":
        job["delivered"] = True
        q._save(job)
    else:
        job.update(state="complete", cleanup_status="pending" if unsafe == "cleanup_pending" else "failed")
        q._save(job)
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    assert q2.batch_status("batch1")["state"] == "stopped"
    assert q2.batch_status("batch1")["progress"][1]["state"] == "untouched"


@pytest.mark.parametrize("existing_target", [False, True])
def test_restart_completed_job_verifies_copy_without_overwriting(setup, existing_target):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    raw = b"saved image test bytes"
    src = q.root / jid / "image.png"
    src.write_bytes(raw)
    job = q.jobs[jid]
    job.update(state="complete", phase="completed", image_path=str(src), sha256=hashlib.sha256(raw).hexdigest(),
               cleanup_status="not_requested")
    q._save(job)
    if existing_target:
        (dest / "a.png").write_bytes(b"existing output")
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    resumed = q2._batch.batches["batch1"]
    assert resumed["state"] == "running"
    q2.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    if existing_target:
        with pytest.raises(FileExistsError):
            q2._batch.tick(resumed)
        assert (dest / "a.png").read_bytes() == b"existing output"
    else:
        q2._batch.tick(resumed)
        assert (dest / "a.png").read_bytes() == raw
        assert resumed["progress"][0]["state"] == "saved"


def test_restart_saved_result_and_fresh_provider_stop(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    src = q.root / jid / "image.png"
    src.write_bytes(b"verified bytes")
    job = q.jobs[jid]
    job.update(state="complete", phase="completed", image_path=str(src),
               sha256=hashlib.sha256(src.read_bytes()).hexdigest(), cleanup_status="deleted")
    q._save(job)
    q._batch.save_result(record, record["progress"][0], job)
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    resumed = q2._batch.batches["batch1"]
    assert resumed["state"] == "running"
    q2._batch.tick(resumed)
    assert resumed["progress"][1]["state"] == "untouched"
    q2.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error="HTTP 429")
    q2._batch.tick(resumed)
    assert resumed["state"] == "stopped"
    assert resumed["progress"][1]["state"] == "untouched" and set(q2.jobs) == {jid}


def test_restart_without_active_run_allowlist_stops(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    q2 = ExtensionQueue(q.root, "test")
    assert q2.batch_status("batch1")["state"] == "stopped"
    assert not q2.jobs


def stopped_completed_batch(setup, *, single=False, cleanup="failed"):
    q, dest, marks = setup
    start(q, dest, marks, [item("a")] if single else None)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = record["progress"][0]["job_id"]
    raw = b"exact completed batch image"
    src = q.root / jid / "image.png"
    src.write_bytes(raw)
    h = hashlib.sha256(raw).hexdigest()
    job = q.jobs[jid]
    job.update(state="complete", phase="completed", image_path=str(src), sha256=h,
               cleanup_status=cleanup, cleanup_error="original cleanup failure")
    q._save(job)
    q._batch._stop(record, "saved-chat cleanup failed; inspect before continuing")
    return q, dest, marks, record, job, raw


@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("single", [False, True])
def test_reconcile_exact_completed_job_is_idempotent_and_never_resends(setup, monkeypatch, existing, single):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup, single=single)
    marker = (marks / "a-attempt.json").read_bytes()
    if existing:
        (dest / "a.png").write_bytes(raw)  # The copy landed before progress was persisted.
    monkeypatch.setattr(q, "submit", lambda *a, **k: pytest.fail("reconciliation must not submit"))
    for _ in range(2):
        receipt = q.batch_reconcile("batch1", "a", job["job_id"], job["sha256"])
        assert receipt["state"] == ("complete" if single else "stopped")
        assert receipt["progress"][0]["state"] == "saved"
    assert (dest / "a.png").read_bytes() == raw
    assert (marks / "a-attempt.json").read_bytes() == marker
    assert set(q.jobs) == {job["job_id"]}
    assert job["cleanup_status"] == "preserved"
    assert job["previous_cleanup_status"] == "failed"
    assert job["cleanup_error"] == "original cleanup failure"
    if single:
        assert receipt["previous_stop_reason"] == "saved-chat cleanup failed; inspect before continuing"
    else:
        assert receipt["progress"][1]["state"] == "untouched"
        assert receipt["stop_reason"] == "saved-chat cleanup failed; inspect before continuing"
        q._batch.tick(record)
        assert len(q.jobs) == 1


@pytest.mark.parametrize("fault", ["job_id", "sha256", "source", "target", "target_symlink", "marker", "prompt", "cleanup", "allowlist", "running"])
def test_reconcile_rejects_uncertain_or_mismatched_evidence_without_changes(setup, fault):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup)
    jid, h = job["job_id"], job["sha256"]
    if fault == "job_id":
        jid = "f" * 32
    elif fault == "sha256":
        h = "0" * 64
    elif fault == "source":
        Path(job["image_path"]).write_bytes(b"changed source")
    elif fault == "target":
        (dest / "a.png").write_bytes(b"different saved output")
    elif fault == "target_symlink":
        (dest / "a.png").symlink_to(job["image_path"])
    elif fault == "marker":
        (marks / "a-attempt.json").write_text("{}")
    elif fault == "prompt":
        job["prompt"] = "another prompt"
    elif fault == "cleanup":
        job["cleanup_status"] = "confirmation_required"
    elif fault == "allowlist":
        q.batch_allowed_runs = frozenset()
    elif fault == "running":
        record["state"] = "running"
    before = json.loads(json.dumps(record))
    with pytest.raises((ValueError, OSError)):
        q.batch_reconcile("batch1", "a", jid, h)
    assert record == before
    assert job["cleanup_status"] == ("confirmation_required" if fault == "cleanup" else "failed")
    assert len(q.jobs) == 1
    if fault == "target":
        assert (dest / "a.png").read_bytes() == b"different saved output"
    if fault == "target_symlink":
        assert (dest / "a.png").is_symlink()


def test_reconcile_saved_progress_survives_restart(setup):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup)
    q._batch.save_result(record, record["progress"][0], job)
    q2 = ExtensionQueue(q.root, "test", batch_allowed_runs=[dest.parent])
    result = q2.batch_reconcile("batch1", "a", job["job_id"], job["sha256"])
    assert result["state"] == "stopped"
    assert result["progress"][0]["state"] == "saved"
    assert result["progress"][1]["state"] == "untouched"
    assert q2.jobs[job["job_id"]]["cleanup_status"] == "preserved"
    assert (dest / "a.png").read_bytes() == raw


@pytest.mark.parametrize("scenario_id", ["../escaped", "/tmp/escaped", "a/b", "a\\b", "a*", ".hidden", "A"])
def test_reconcile_rejects_malicious_scenario_before_file_access(setup, monkeypatch, scenario_id):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup, single=True)
    record["items"][0]["scenario_id"] = scenario_id
    record["progress"][0]["scenario_id"] = scenario_id
    manifest = {key: record[key] for key in ("batch_id", "items", "destination", "attempts")}
    record["manifest_hash"] = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    monkeypatch.setattr("chatgpt_api.extension_batch.read_regular", lambda *a: pytest.fail("invalid ID must be rejected before file access"))
    with pytest.raises(ValueError, match="invalid scenario ID"):
        q.batch_reconcile("batch1", scenario_id, job["job_id"], job["sha256"])
    assert record["state"] == "stopped" and job["cleanup_status"] == "failed"
    assert not list(dest.iterdir())


@pytest.mark.parametrize("field", ["items", "batch_id", "destination", "attempts", "manifest_hash"])
def test_reconcile_rejects_tampered_manifest_before_file_access(setup, monkeypatch, field):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup)
    if field == "items":
        record["items"][1]["prompt"] = "tampered untouched prompt"
    else:
        record[field] = "tampered"
    monkeypatch.setattr("chatgpt_api.extension_batch.read_regular", lambda *a: pytest.fail("bad manifest must be rejected before file access"))
    with pytest.raises(ValueError, match="manifest hash mismatch"):
        q.batch_reconcile("batch1", "a", job["job_id"], job["sha256"])
    assert record["state"] == "stopped" and job["cleanup_status"] == "failed"
    assert not list(dest.iterdir())


def test_save_result_rejects_traversal_in_durable_progress(setup):
    q, dest, marks, record, job, raw = stopped_completed_batch(setup)
    record["progress"][0]["scenario_id"] = "../escaped"
    escaped = dest.parent / "escaped.png"
    with pytest.raises(ValueError, match="invalid scenario ID"):
        q._batch.save_result(record, record["progress"][0], job, allow_existing=True)
    assert not escaped.exists() and not list(dest.iterdir())
    assert record["progress"][0]["state"] == "reserved"


def test_in_flight_other_tab_error_waits_and_recovers_on_result(setup):
    import base64
    import io
    from PIL import Image

    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error="transient composer glitch")
    q._batch.tick(record)
    assert record["state"] == "running"
    assert set(q.jobs) == {jid}
    assert record["progress"][1]["state"] == "untouched"

    q.phase(CLIENT, jid, "result_captured", 7, chat)
    buf = io.BytesIO()
    Image.new("RGB", (512, 512), "blue").save(buf, format="PNG")
    q.result(CLIENT, jid, image_base64=base64.b64encode(buf.getvalue()).decode(), chat_path=chat)
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7, tab_error="")
    q._batch.tick(record)
    assert record["state"] == "running"
    assert record["progress"][0]["state"] == "saved"
    assert record["progress"][1]["state"] == "reserved"
    assert record["progress"][1]["job_id"] != jid


def test_in_flight_other_tab_error_stops_when_deadline_expires(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    chat = "/c/123e4567-e89b-12d3-a456-426614174000"
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.phase(CLIENT, jid, "remote_started", 7, chat)
    err = "Content worker already running plus extra"
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error=err)
    q._batch.tick(record)
    assert record["state"] == "running"
    q._batch.composer_deadlines["batch1"] = 0
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["stop_detail"]["tab_error_class"] == "other"
    assert record["stop_tab_error"] == err
    assert set(q.jobs) == {jid}
    assert record["progress"][1]["state"] == "untouched"


def test_between_jobs_unknown_tab_error_waits_then_stops_on_deadline(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    err = "Unexpected temporary composer state"
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_id=7, tab_error=err)
    q._batch.tick(record)
    assert record["state"] == "running"
    assert not q.jobs
    q._batch.composer_deadlines["batch1"] = 0
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["stop_detail"]["tab_error_class"] == "other"
    assert record["stop_tab_error"] == err
    assert not q.jobs
    assert record["progress"][0]["state"] == "untouched"


def test_ready_heartbeat_immediately_reserves_next_batch_item(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    claimed = q.claim(CLIENT)
    record = q._batch.batches["batch1"]
    assert record["progress"][0]["state"] == "reserved"
    assert claimed["job_id"] == record["progress"][0]["job_id"]


def test_batch_auto_prepares_fresh_plain_chat_without_manual_create_image(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    plain_err = "Select native Create image in a normal fresh chat first. Plain chat and temporary chat are not image mode."
    record = q._batch.batches["batch1"]

    # When tab_idle=False, must not reserve.
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_idle=False, tab_id=7, tab_error=plain_err)
    assert q.claim(CLIENT) == {}
    assert record["progress"][0]["state"] == "untouched"

    # When tab_idle=True, reserves immediately and claim() returns it so worker.js auto-prepares Create image.
    q.heartbeat(CLIENT, "test", tab_ready=False, tab_idle=True, tab_id=7, tab_error=plain_err)
    claimed = q.claim(CLIENT)
    assert record["progress"][0]["state"] == "reserved"
    assert claimed["job_id"] == record["progress"][0]["job_id"]


def test_batch_stop_and_resume_untouched_skips_halted_item(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    q.phase(CLIENT, jid, "submit_attempted", 7)
    q.result(CLIENT, jid, error="Submission attempted. Timed out before a remote chat was bound.")
    q._batch.tick(record)
    assert record["state"] == "stopped"
    summary = q.status()["latest_batch"]
    assert summary["batch_id"] == "batch1"
    assert summary["untouched"] == 1

    # A halted job may already have reached ChatGPT: Resume must refuse until the owner inspects and resolves it.
    assert q.halted_job == jid
    assert summary["can_resume"] is False
    with pytest.raises(ValueError, match="queue is halted"):
        q.batch_resume(CLIENT, "batch1")
    assert q.halted_job == jid
    q.resolve(jid, inspected_chatgpt=True)
    assert q.status()["latest_batch"]["can_resume"] is True
    resumed = q.batch_resume(CLIENT, "batch1")
    assert resumed["batch_id"] == "batch1-r1"
    assert resumed["state"] == "running"
    assert resumed["total"] == 1
    assert q.halted_job is None
    assert q.jobs[jid]["state"] == "failed"

    # Pause from console while running.
    paused = q.batch_stop(CLIENT, "batch1-r1")
    assert paused["state"] == "stopped"
    assert paused["can_resume"] is True

    # Safety stop refuses console resume.
    q._batch.batches["batch1-r1"]["stop_detail"] = {"tab_error_class": "rate_limit"}
    with pytest.raises(ValueError, match="safety stop"):
        q.batch_resume(CLIENT, "batch1-r1")


def test_stop_keeps_safety_class_from_job_error_after_tab_error_clears(setup):
    q, dest, marks = setup
    start(q, dest, marks)
    record = q._batch.batches["batch1"]
    q._batch.tick(record)
    jid = q.claim(CLIENT)["job_id"]
    q.phase(CLIENT, jid, "submit_attempted", 7)
    # The job fails on verification, but the tab error is already clear when the feeder stops.
    q.result(CLIENT, jid, error="Owner action required: complete verification in ChatGPT.")
    q.heartbeat(CLIENT, "test", tab_ready=True, tab_id=7)
    q.halted_job = None  # Isolate the safety class from the halt gate.
    q._batch.tick(record)
    assert record["state"] == "stopped"
    assert record["stop_detail"]["tab_error_class"] == "verification"
    assert q.status()["latest_batch"]["can_resume"] is False
    with pytest.raises(ValueError, match="safety stop"):
        q.batch_resume(CLIENT, "batch1")
