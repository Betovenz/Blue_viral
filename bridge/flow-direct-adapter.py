import asyncio
import importlib.util
import json
import os
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path


FLOW_MEDIA_ROOT = Path(os.environ.get("BLUE_VIRAL_FLOW_REFERENCE_ROOT", r"C:\Users\Blue\Documents\AutoGT Pro"))
REF_BRIDGE = FLOW_MEDIA_ROOT / "lib" / "media-core" / "flow_backend_bridge.py"

# What Flow should do when a video renders but its AUDIO track fails to generate.
#
# BLOCK_SILENCED_VIDEOS (the default kept here) tells Flow to fail the whole generation, which is
# what produces "สร้างเสียงไม่สำเร็จ / Audio generation failed" - Flow states it does not bill for
# it. Flow's own UI offers the other side of this switch ("show videos with sound off"), and the
# merge step downstream already synthesises silence for a clip with no audio stream
# (see anullsrc in bridge/flow-engine.mjs), so a silent clip would flow through fine.
#
# The exact enum for that alternative is NOT documented in anything available here, and guessing
# an invalid enum would make every video request fail. So this stays overridable rather than
# changed: set BLUE_VIRAL_FLOW_AUDIO_FAILURE_PREFERENCE once the real value has been observed in a
# capture of Flow's own request with that setting turned on.
AUDIO_FAILURE_PREFERENCE = (
    os.environ.get("BLUE_VIRAL_FLOW_AUDIO_FAILURE_PREFERENCE", "").strip()
    or "BLOCK_SILENCED_VIDEOS"
)
BANANA_2_IMAGE_MODEL = "NARWHAL"
ABRA_REFERENCE_VIDEO_MODEL = "abra_r2v_10s"
ABRA_VIDEO_MODEL_DURATIONS = {
    "abra_r2v_4s": 4,
    "abra_r2v_6s": 6,
    "abra_r2v_8s": 8,
    "abra_r2v_10s": 10,
}
# Same batchAsyncGenerateVideoReferenceImages contract as Abra R2V (submit with
# referenceImages + videoModelKey, poll for the result) — confirmed live: Flow accepts
# this model through that exact endpoint and returns MEDIA_GENERATION_STATUS_SUCCESSFUL,
# it just needs the model key substituted in. Free (cost 0) on SERVICE_TIER_ADVANCED.
VEO_R2V_LOW_PRIORITY_MODEL = "veo_3_1_r2v_lite_low_priority"
# Regular-priority counterpart of VEO_R2V_LOW_PRIORITY_MODEL — same R2V submit/poll
# contract, just without the low-priority queue tradeoff.
VEO_R2V_MODEL = "veo_3_1_r2v_lite"
REFERENCE_TO_VIDEO_MODEL_DURATIONS = {
    **ABRA_VIDEO_MODEL_DURATIONS,
    VEO_R2V_LOW_PRIORITY_MODEL: 8,
    VEO_R2V_MODEL: 8,
}
ALLOWED_VIDEO_MODELS = set(REFERENCE_TO_VIDEO_MODEL_DURATIONS)


class FlowPreSubmitError(RuntimeError):
    """A local contract failure proven to occur before any provider HTTP request."""


def load_reference():
    if not REF_BRIDGE.is_file():
        raise RuntimeError("External Flow media reference is unavailable")
    spec = importlib.util.spec_from_file_location("blueviral_flow_media_reference", REF_BRIDGE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    configured_roots = [
        Path(value)
        for value in os.environ.get("BLUE_VIRAL_FLOW_REFERENCE_ROOTS", "").split(os.pathsep)
        if value.strip()
    ]
    if configured_roots:
        module.REF_EXTRACTED_DIRS = configured_roots
    return module


async def account_context(reference, payload):
    labs_generate, _ = reference.load_labs_engine()
    client = labs_generate.LabsGenerateClient(timeout=180.0)
    access_token, cookie_header, _ = await reference.get_labs_access_token(
        client,
        cookie_inject=reference.first_text(payload.get("cookieInject")),
        labs_cookie=reference.first_text(payload.get("cookie")),
    )
    return client, access_token, cookie_header


def deep_find(value, key):
    if isinstance(value, dict):
        if value.get(key):
            return value.get(key)
        for nested in value.values():
            found = deep_find(nested, key)
            if found:
                return found
    elif isinstance(value, list):
        for nested in value:
            found = deep_find(nested, key)
            if found:
                return found
    return None


def accepted_image_media(labs_generate, data):
    media_entries = data.get("media") if isinstance(data, dict) else None
    media = media_entries[0] if isinstance(media_entries, list) and media_entries and isinstance(media_entries[0], dict) else {}
    media_name = str(media.get("mediaId") or media.get("name") or deep_find(media, "mediaId") or "").strip()
    if not media_name:
        raise RuntimeError("Google Flow accepted an image workflow without a media name")
    workflows = data.get("workflows") if isinstance(data, dict) else None
    workflow = workflows[0] if isinstance(workflows, list) and workflows and isinstance(workflows[0], dict) else {}
    workflow_id = str(workflow.get("workflowId") or workflow.get("name") or deep_find(data, "workflowId") or "").strip()
    dimensions = deep_find(media, "dimensions")
    dimensions = dimensions if isinstance(dimensions, dict) else {}
    return labs_generate.GeneratedMedia(
        media_id=media_name,
        url="",
        media_type="image",
        width=dimensions.get("width"),
        height=dimensions.get("height"),
        workflow_id=workflow_id or None,
    )


async def start_flow_image(reference, payload, options):
    project_id = reference.first_text(options.get("projectId"), payload.get("projectId"))
    prompt = reference.first_text(options.get("prompt"), payload.get("prompt"))
    recaptcha_token = reference.first_text(payload.get("imageCaptcha"))
    image_model = reference.first_text(options.get("imageModel")) or BANANA_2_IMAGE_MODEL
    if not project_id or not prompt or not recaptcha_token:
        raise RuntimeError("Flow image start requires project, prompt, and fresh captcha")
    if image_model != BANANA_2_IMAGE_MODEL:
        raise RuntimeError("Project image generation requires Banana 2 (NARWHAL)")
    reference_ids = [str(value).strip() for value in options.get("referenceImageIds", []) if str(value).strip()]
    seed = int(options.get("seed")) if str(options.get("seed") or "").isdigit() else secrets.randbelow(1_000_000)
    labs_generate, _ = reference.load_labs_engine()
    client, access_token, _ = await account_context(reference, payload)
    original_media_from = labs_generate._media_from

    def media_from_compatible(data, media_type):
        try:
            return original_media_from(data, media_type)
        except Exception as exc:
            if media_type != "image" or "no image URL in response" not in str(exc):
                raise
            # Flow now sometimes acknowledges the image asynchronously with
            # {media, workflows}. Preserve that accepted media instead of
            # treating the missing immediate signed URL as a failed submit.
            return accepted_image_media(labs_generate, data)

    labs_generate._media_from = media_from_compatible
    try:
        generated = await reference.with_timeout(
            "Google Flow image submission",
            client.generate_image(
                access_token=access_token,
                recaptcha_token=recaptcha_token,
                project_id=project_id,
                prompt=prompt,
                aspect="portrait",
                model=image_model,
                seed=seed,
                reference_image_ids=reference_ids or None,
                proxy=None,
            ),
            seconds=250,
        )
    finally:
        labs_generate._media_from = original_media_from
    result = reference.media_to_result(generated, "image", project_id)
    result.update({
        "pendingMediaName": str(result.get("mediaId") or ""),
        "referenceImageIds": reference_ids,
        "seed": seed,
    })
    return result


async def poll_flow_image(reference, payload, options):
    project_id = reference.first_text(options.get("projectId"), payload.get("projectId"))
    media_name = reference.first_text(options.get("pendingMediaName"), options.get("mediaId"))
    workflow_id = reference.first_text(options.get("workflowId"))
    if not project_id or not media_name:
        raise RuntimeError("Flow image poll requires the persisted accepted checkpoint")
    client, _, cookie_header = await account_context(reference, payload)
    if not hasattr(client, "_resolve_video_url"):
        raise RuntimeError("External Flow media URL redirect resolver is unavailable")

    async def resolve_when_ready():
        deadline = asyncio.get_running_loop().time() + 300
        last_error = None
        while asyncio.get_running_loop().time() < deadline:
            try:
                media_url = await client._resolve_video_url(
                    cookie_header=cookie_header,
                    media_name=media_name,
                    proxy=None,
                )
                if str(media_url or "").strip():
                    return str(media_url).strip()
            except Exception as exc:
                last_error = exc
                if any(value in str(exc).lower() for value in ("unauthorized", "forbidden", " 401", " 403")):
                    raise
            await asyncio.sleep(2)
        raise RuntimeError("Google Flow image URL did not become ready within 300 seconds") from last_error

    media_url = await resolve_when_ready()
    return {
        "ok": True,
        "mediaUrl": media_url,
        "mediaType": "image",
        "mediaId": media_name,
        "pendingMediaName": media_name,
        "workflowId": workflow_id,
        "projectId": project_id,
        "referenceImageIds": [str(value).strip() for value in options.get("referenceImageIds", []) if str(value).strip()],
        "seed": int(options.get("seed")) if str(options.get("seed") or "").isdigit() else None,
        "width": options.get("width"),
        "height": options.get("height"),
    }


async def start_abra_reference_video(reference, payload, options):
    project_id = reference.first_text(options.get("projectId"), payload.get("projectId"))
    prompt = reference.first_text(options.get("promptVideo"), payload.get("prompt"))
    storyboard_media_id = reference.first_text(options.get("startImageMediaId"), payload.get("startImageMediaId"))
    recaptcha_token = reference.first_text(payload.get("videoCaptcha"))
    video_model = reference.first_text(options.get("videoModel"), options.get("videoModelName")) or ABRA_REFERENCE_VIDEO_MODEL
    if video_model not in REFERENCE_TO_VIDEO_MODEL_DURATIONS:
        raise RuntimeError("Unsupported Reference-to-Video model")
    if not project_id or not prompt or not storyboard_media_id or not recaptcha_token:
        raise RuntimeError("Abra Reference-to-Video requires project, prompt, Storyboard mediaId, and fresh captcha")

    labs_generate, _ = reference.load_labs_engine()
    client, access_token, _ = await account_context(reference, payload)
    required_runtime = ("_client_context", "_session_id", "VIDEO_ASPECTS", "SANDBOX_BASE")
    if any(not hasattr(labs_generate, name) for name in required_runtime):
        raise RuntimeError("External Flow Reference-to-Video transport contract is unavailable")
    if not all(hasattr(client, name) for name in ("_http", "_post", "poll_video")):
        raise RuntimeError("External Flow Reference-to-Video client primitives are unavailable")

    try:
        context = labs_generate._client_context(
            recaptcha_token,
            project_id,
            labs_generate._session_id(),
            tier=None,
        )
    except TypeError as exc:
        raise FlowPreSubmitError("FLOW_R2V_CLIENT_CONTEXT_CONTRACT_INVALID") from exc
    aspect_ratio = labs_generate.VIDEO_ASPECTS.get("portrait")
    if not aspect_ratio:
        raise RuntimeError("External Flow portrait video aspect contract is unavailable")
    seed = int(options.get("seed")) if str(options.get("seed") or "").isdigit() else secrets.randbelow(1_000_000)
    batch_id = reference.first_text(options.get("batchId")) or str(uuid.uuid4())
    request = {
        "aspectRatio": aspect_ratio,
        "textInput": {"structuredPrompt": {"parts": [{"text": prompt}]}},
        "videoModelKey": video_model,
        "seed": seed,
        "metadata": {},
        "referenceImages": [{
            "mediaId": storyboard_media_id,
            "imageUsageType": "IMAGE_USAGE_TYPE_ASSET",
        }],
    }
    body = {
        "mediaGenerationContext": {
            "batchId": batch_id,
            "audioFailurePreference": AUDIO_FAILURE_PREFERENCE,
        },
        "clientContext": context,
        "requests": [request],
        "useV2ModelConfig": True,
    }
    endpoint = f"{labs_generate.SANDBOX_BASE}/video:batchAsyncGenerateVideoReferenceImages"
    async with client._http(None) as http_client:
        data = await client._post(http_client, endpoint, access_token, body)
    media_entries = data.get("media") if isinstance(data, dict) else None
    media_name = media_entries[0].get("name") if isinstance(media_entries, list) and media_entries and isinstance(media_entries[0], dict) else None
    media_name = media_name or deep_find(data, "name")
    workflows = data.get("workflows") if isinstance(data, dict) else None
    workflow_id = workflows[0].get("name") if isinstance(workflows, list) and workflows and isinstance(workflows[0], dict) else None
    workflow_id = workflow_id or deep_find(data, "workflowId")
    if not media_name:
        raise RuntimeError("Abra Reference-to-Video start returned no media name")
    return {
        "ok": True,
        "projectId": project_id,
        "pendingMediaName": str(media_name),
        "workflowId": str(workflow_id or ""),
        "batchId": batch_id,
        "seed": seed,
        "startImageMediaId": storyboard_media_id,
        "referenceImageIds": [storyboard_media_id],
        "videoModel": video_model,
        "videoGenerationMode": "VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO",
    }


async def poll_abra_reference_video(reference, payload, options):
    project_id = reference.first_text(options.get("projectId"), payload.get("projectId"))
    media_name = reference.first_text(options.get("pendingMediaName"))
    workflow_id = reference.first_text(options.get("workflowId"))
    storyboard_media_id = reference.first_text(options.get("startImageMediaId"))
    video_model = reference.first_text(options.get("videoModel"), options.get("videoModelName")) or ABRA_REFERENCE_VIDEO_MODEL
    if video_model not in REFERENCE_TO_VIDEO_MODEL_DURATIONS:
        raise RuntimeError("Unsupported Reference-to-Video model")
    if not project_id or not media_name or not storyboard_media_id:
        raise RuntimeError("Abra Reference-to-Video poll requires the persisted accepted checkpoint")
    client, access_token, cookie_header = await account_context(reference, payload)
    generated = await reference.with_timeout(
        "Google Flow Abra Reference-to-Video polling",
        client.poll_video(
            access_token=access_token,
            media_name=media_name,
            project_id=project_id,
            cookie_header=cookie_header,
            timeout=1200.0,
            interval=5.0,
            proxy=None,
        ),
        seconds=1210,
    )
    result = reference.media_to_result(generated, "video", project_id)
    if not result.get("workflowId") and workflow_id:
        result["workflowId"] = str(workflow_id)
    result["startImageMediaId"] = storyboard_media_id
    result["referenceImageIds"] = [storyboard_media_id]
    result["videoModel"] = video_model
    result["videoGenerationMode"] = "VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO"
    return result


async def generate_abra_reference_video(reference, payload, options):
    accepted = await start_abra_reference_video(reference, payload, options)
    poll_options = {**options, **accepted}
    return await poll_abra_reference_video(reference, payload, poll_options)


async def run(payload):
    reference = load_reference()
    operation = str(payload.get("operation") or "generate").strip().lower()
    options = payload.get("options") or {}
    if operation == "probe_session":
        _, access_token, _ = await account_context(reference, payload)
        if not access_token:
            raise RuntimeError("Google Flow Direct API session is not authenticated")
        return {"ok": True, "authenticated": True}
    if operation == "create_project":
        client, _, cookie_header = await account_context(reference, payload)
        project_title = str(options.get("title") or "Blue Viral").strip()[:200] or "Blue Viral"
        project_id = await reference.with_timeout(
            "Google Flow create project",
            client.create_project(cookie_header=cookie_header, title=project_title),
            seconds=60,
        )
        if not project_id:
            raise RuntimeError("Google Flow project was not created")
        return {"ok": True, "projectId": project_id}
    if operation == "start_reference_video":
        return await start_abra_reference_video(reference, payload, options)
    if operation == "poll_reference_video":
        return await poll_abra_reference_video(reference, payload, options)
    if operation == "start_image":
        return await start_flow_image(reference, payload, options)
    if operation == "poll_image":
        return await poll_flow_image(reference, payload, options)
    if operation == "get_credits":
        _, access_token, _ = await account_context(reference, payload)
        labs_module = sys.modules.get("triple_bot_app.labs")
        credit_urls = tuple(getattr(labs_module, "CREDIT_URLS", ()))
        api_key = str(getattr(labs_module, "LABS_API_KEY", "") or "").strip()
        if not credit_urls or not api_key:
            raise RuntimeError("External Flow credit lookup contract is unavailable")

        def fetch_credit():
            last_error = None
            for raw_url in credit_urls:
                try:
                    parsed = urllib.parse.urlsplit(str(raw_url))
                    if parsed.scheme != "https" or parsed.hostname != "aisandbox-pa.googleapis.com" or parsed.path != "/v1/credits":
                        continue
                    # CREDIT_URLS from the reference already carries a key today. Replace it
                    # instead of appending a second `key` query parameter: Google rejects the
                    # duplicated-key request even though the Flow session itself is valid.
                    query = [
                        (name, value)
                        for name, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
                        if name.lower() != "key"
                    ]
                    query.append(("key", api_key))
                    url = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(query), ""))
                    request = urllib.request.Request(url, headers={
                        "Accept": "*/*",
                        "Authorization": f"Bearer {access_token}",
                        "Origin": "https://labs.google",
                        "Referer": "https://labs.google/",
                    })
                    with urllib.request.urlopen(request, timeout=30) as response:
                        body = response.read(1024 * 1024 + 1)
                    if len(body) > 1024 * 1024:
                        raise RuntimeError("Google Flow credit response is too large")
                    response_payload = json.loads(body.decode("utf-8", errors="strict"))
                    if not isinstance(response_payload, dict):
                        raise RuntimeError("Google Flow credit response is not an object")
                    # The public balance is defined by the top-level `credits` field. A valid
                    # response with that field omitted means zero; do not deep-search another
                    # numeric field and accidentally report a tier/quota value as the balance.
                    credit = response_payload.get("credits", 0)
                    if credit is None:
                        credit = 0
                    if isinstance(credit, bool) or not isinstance(credit, (int, float)) or int(credit) < 0:
                        raise RuntimeError("Google Flow returned invalid credits")
                    subscription_credit = response_payload.get("subscriptionCredits")
                    if subscription_credit is not None and (isinstance(subscription_credit, bool) or not isinstance(subscription_credit, (int, float)) or int(subscription_credit) < 0):
                        raise RuntimeError("Google Flow returned invalid subscription credits")
                    return {
                        "credits": int(credit),
                        "subscriptionCredits": int(subscription_credit) if subscription_credit is not None else None,
                        "userPaygateTier": str(response_payload.get("userPaygateTier") or "").strip() or None,
                        "sku": str(response_payload.get("sku") or "").strip() or None,
                        "serviceTier": str(response_payload.get("serviceTier") or "").strip() or None,
                    }
                except urllib.error.HTTPError as exc:
                    if exc.code in (401, 403):
                        raise RuntimeError("FLOW_CREDIT_SESSION_EXPIRED") from exc
                    last_error = exc
                except Exception as exc:
                    last_error = exc
            if last_error:
                raise RuntimeError("Google Flow credit lookup failed") from last_error
            raise RuntimeError("Google Flow credit endpoint is unavailable")

        credits = await asyncio.to_thread(fetch_credit)
        return {"ok": True, **credits}
    if operation == "upload_reference":
        project_id = reference.first_text(options.get("projectId"), payload.get("projectId"))
        image_source = reference.first_text(options.get("referenceImage"), payload.get("referenceImage"))
        if not project_id or not image_source:
            raise RuntimeError("Flow project and Character reference image are required")
        client, access_token, _ = await account_context(reference, payload)
        media_id = await reference.upload_reference_image(
            client,
            access_token=access_token,
            project_id=project_id,
            image_source=image_source,
        )
        if not media_id:
            raise RuntimeError("Flow did not return a Character reference mediaId")
        return {"ok": True, "projectId": project_id, "mediaId": media_id}

    forwarded = dict(payload)
    forwarded_options = dict(options)
    media_type = str(payload.get("mediaType") or "").strip().lower()
    if media_type == "image":
        requested_image_model = str(forwarded_options.get("imageModel") or BANANA_2_IMAGE_MODEL).strip()
        if requested_image_model != BANANA_2_IMAGE_MODEL:
            raise RuntimeError("Project image generation requires Banana 2 (NARWHAL)")
        forwarded_options["imageModel"] = BANANA_2_IMAGE_MODEL
        if forwarded_options.get("seed") is not None:
            try:
                forwarded_options["seed"] = int(forwarded_options["seed"])
            except (TypeError, ValueError) as exc:
                raise RuntimeError("Project image seed must be an integer") from exc
    requested_video_model = str(forwarded_options.get("videoModelName") or forwarded_options.get("videoModel") or "").strip()
    if media_type == "video":
        if requested_video_model not in ALLOWED_VIDEO_MODELS:
            raise RuntimeError("Unsupported Flow video model")
        start_image_media_id = str(forwarded_options.get("startImageMediaId") or payload.get("startImageMediaId") or "").strip()
        if not start_image_media_id:
            raise RuntimeError("Flow video generation requires the persisted Storyboard mediaId")
        forwarded_options["startImageMediaId"] = start_image_media_id
        forwarded_options["videoModel"] = requested_video_model
        forwarded_options["videoModelName"] = requested_video_model
    forwarded["options"] = forwarded_options

    reference_ids = forwarded_options.get("referenceImageIds") or []
    reference_ids = [str(value).strip() for value in reference_ids if str(value).strip()]
    original_upload = reference.upload_reference_image
    original_video_model = reference.video_model_value
    if requested_video_model in ALLOWED_VIDEO_MODELS:
        reference.video_model_value = lambda _value: requested_video_model

    if media_type == "video" and requested_video_model in REFERENCE_TO_VIDEO_MODEL_DURATIONS:
        try:
            return await generate_abra_reference_video(reference, forwarded, forwarded_options)
        finally:
            reference.video_model_value = original_video_model

    if not reference_ids:
        try:
            result = await reference.run(forwarded)
        finally:
            reference.video_model_value = original_video_model
        if media_type == "image" and forwarded_options.get("seed") is not None:
            result["seed"] = forwarded_options["seed"]
        return result

    async def existing_reference(*_args, **_kwargs):
        return reference_ids[0]

    reference.upload_reference_image = existing_reference
    forwarded_options["productImage"] = "blueviral-existing-character-reference"
    try:
        result = await reference.run(forwarded)
    finally:
        reference.upload_reference_image = original_upload
        reference.video_model_value = original_video_model
    result["referenceImageIds"] = reference_ids
    if media_type == "image" and forwarded_options.get("seed") is not None:
        result["seed"] = forwarded_options["seed"]
    return result


def main():
    payload = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace") or "{}")
    try:
        result = asyncio.run(run(payload))
        code = 0
    except Exception as exc:
        result = {
            "ok": False,
            "error": str(exc),
            **({
                "code": "FLOW_PRE_SUBMIT_FAILED",
                "safeToRetry": True,
                "submitState": "before_http_submit",
            } if isinstance(exc, FlowPreSubmitError) else {}),
        }
        code = 1
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()
    if code:
        sys.exit(code)


if __name__ == "__main__":
    main()
