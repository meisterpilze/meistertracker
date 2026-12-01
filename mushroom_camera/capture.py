"""
RTSP frame capture via OpenCV.

grab_frame() opens the stream, skips a handful of frames so the camera's
auto-exposure settles, returns one BGR numpy array, then closes the stream.
Returns None on any failure so the caller can log and continue.

Camera URLs usually carry credentials (rtsp://user:pass@host/stream), so
nothing here logs a URL without passing it through redact_url() first.
"""
import logging
from urllib.parse import urlsplit

import cv2
import numpy as np

log = logging.getLogger(__name__)

_RTSP_TIMEOUT_MS = 10_000
_WARMUP_FRAMES = 5


def redact_url(url: str) -> str:
    """Return the URL without its user:password part, for logging.

    >>> redact_url("rtsp://user:pass@cam.example.com:554/stream1")
    'rtsp://***@cam.example.com:554/stream1'
    >>> redact_url("rtsp://cam.example.com/stream1")
    'rtsp://cam.example.com/stream1'
    >>> redact_url("not a url")
    'not a url'
    """
    try:
        parts = urlsplit(url or "")
    except ValueError:
        return "<unparsable url>"
    if "@" not in parts.netloc:
        if "@" in (url or ""):
            # Something urlsplit did not recognise as userinfo; drop the lot.
            return "<url with credentials>"
        return url or ""
    host = parts.netloc.rsplit("@", 1)[1]
    redacted = f"{parts.scheme}://***@{host}{parts.path}"
    if parts.query:
        redacted += "?" + parts.query
    return redacted


def _open(rtsp_url: str):
    # The timeouts only take effect when given at open time; cap.set() after
    # the constructor has already opened (or failed to open) the stream.
    # The params overload exists from OpenCV 4.5.2 on; keep a fallback for
    # an older build, where the timeouts are FFmpeg's defaults.
    try:
        return cv2.VideoCapture(
            rtsp_url,
            cv2.CAP_FFMPEG,
            [
                cv2.CAP_PROP_OPEN_TIMEOUT_MSEC,
                _RTSP_TIMEOUT_MS,
                cv2.CAP_PROP_READ_TIMEOUT_MSEC,
                _RTSP_TIMEOUT_MS,
            ],
        )
    except (TypeError, AttributeError, cv2.error):
        return cv2.VideoCapture(rtsp_url, cv2.CAP_FFMPEG)


def grab_frame(rtsp_url: str) -> np.ndarray | None:
    cap = _open(rtsp_url)
    try:
        if not cap.isOpened():
            log.error("Cannot open RTSP stream: %s", redact_url(rtsp_url))
            return None
        for _ in range(_WARMUP_FRAMES):
            cap.grab()
        ok, frame = cap.read()
        if not ok or frame is None:
            log.error("Failed to read frame from %s", redact_url(rtsp_url))
            return None
        return frame
    finally:
        cap.release()
