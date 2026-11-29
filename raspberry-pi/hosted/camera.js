const { createHash, createHmac } = require("node:crypto");
const { redisRequest } = require("./reports");

const DEMAND_KEY = "desk-occupancy:v1:camera-demand";
const FRAME_KEY = "desk-occupancy:v1:camera-frame";
const FAILURES_KEY_PREFIX = "desk-occupancy:v1:camera-failures:";
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_SECONDS = 5 * 60;
const DEMAND_SECONDS = 15;
const FRAME_SECONDS = 8;
const MAX_FRAME_BYTES = 320 * 1024;
const MAX_ENCODED_BYTES = Math.ceil(MAX_FRAME_BYTES / 3) * 4;
const MAX_CAMERA_BODY_BYTES = MAX_ENCODED_BYTES + 128;
const STORE_FRAME = [
  "if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end",
  "redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])",
  "return 1",
].join("\n");
// Check the lock, count failures, and read the frame in one Redis operation.
const REQUEST_FRAME = [
  "local failures = tonumber(redis.call('GET', KEYS[1]) or '0')",
  "local limit = tonumber(ARGV[2])",
  "local lockSeconds = tonumber(ARGV[3])",
  "if failures >= limit then",
  "  return math.max(1, redis.call('TTL', KEYS[1]))",
  "end",
  "if ARGV[1] == '0' then",
  "  failures = redis.call('INCR', KEYS[1])",
  "  if failures == 1 or failures == limit then redis.call('EXPIRE', KEYS[1], lockSeconds) end",
  "  if failures == limit then return lockSeconds end",
  "  return 0",
  "end",
  "redis.call('SET', KEYS[2], '1', 'EX', ARGV[4])",
  "return redis.call('GET', KEYS[3])",
].join("\n");

class InvalidCameraFrame extends Error {}

function cameraViewerKey() {
  const key = process.env.DESK_CAMERA_VIEWER_KEY;
  return typeof key === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(key)
    && key !== process.env.DESK_INGEST_TOKEN ? key : null;
}

function isPreviewJpeg(image) {
  if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9) {
    return false;
  }

  let hasDimensions = false;
  let offset = 2;
  while (offset + 4 <= image.length) {
    if (image[offset++] !== 0xff) return false;
    while (image[offset] === 0xff) offset += 1;
    const marker = image[offset++];
    if (offset + 2 > image.length) return false;
    const length = image.readUInt16BE(offset);
    if (length < 2 || offset + length >= image.length - 2) return false;

    if (marker === 0xc0 || marker === 0xc2) {
      if (hasDimensions || length < 8 || image[offset + 2] !== 8) return false;
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      const components = image[offset + 7];
      if (width === 0 || height === 0 || width > 960 || height > 540 || width * 9 !== height * 16
        || (components !== 1 && components !== 3) || length !== 8 + 3 * components) return false;
      hasDimensions = true;
    }
    if (marker === 0xda) {
      const components = image[offset + 2];
      return hasDimensions && components >= 1 && components <= 3 && length === 6 + 2 * components;
    }
    offset += length;
  }
  return false;
}

function decodeCameraFrame(value) {
  if (typeof value !== "string" || value.length > MAX_ENCODED_BYTES) throw new InvalidCameraFrame();
  const image = Buffer.from(value, "base64");
  if (image.length > MAX_FRAME_BYTES || image.toString("base64") !== value || !isPreviewJpeg(image)) {
    throw new InvalidCameraFrame();
  }
  return image;
}

function readUploadedFrame(body) {
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    if (Buffer.byteLength(body) > MAX_CAMERA_BODY_BYTES) throw new InvalidCameraFrame();
    try {
      body = JSON.parse(body);
    } catch {
      throw new InvalidCameraFrame();
    }
  }
  if (!body || typeof body !== "object" || !Object.hasOwn(body, "image") || Object.keys(body).length !== 1) {
    throw new InvalidCameraFrame();
  }
  decodeCameraFrame(body.image);
  return body.image;
}

function redisBoolean(response) {
  if (!response || (response.result !== 0 && response.result !== 1) || Object.hasOwn(response, "error")) {
    throw new Error("Camera storage is unavailable");
  }
  return response.result === 1;
}

async function cameraRequested() {
  if (!cameraViewerKey()) return false;
  return redisBoolean(await redisRequest(["EXISTS", DEMAND_KEY]));
}

async function requestCameraFrame(source, authorized) {
  const secret = process.env.DESK_INGEST_TOKEN;
  const digest = secret ? createHmac("sha256", secret) : createHash("sha256");
  const failuresKey = FAILURES_KEY_PREFIX + digest.update(source).digest("hex");
  const response = await redisRequest([
    "EVAL", REQUEST_FRAME, 3, failuresKey, DEMAND_KEY, FRAME_KEY,
    authorized ? 1 : 0, MAX_FAILED_ATTEMPTS, LOCK_SECONDS, DEMAND_SECONDS,
  ]);
  if (response && Object.hasOwn(response, "result") && !Object.hasOwn(response, "error")) {
    const { result } = response;
    if (Number.isInteger(result) && result >= 1 && result <= LOCK_SECONDS) return { retryAfter: result };
    if (!authorized && result === 0) return {};
    if (authorized && result === null) return { frame: null };
    if (authorized && typeof result === "string") return { frame: decodeCameraFrame(result) };
  }
  throw new Error("Camera storage is unavailable");
}

async function publishCameraFrame(frame) {
  return redisBoolean(await redisRequest(["EVAL", STORE_FRAME, 2, DEMAND_KEY, FRAME_KEY, frame, FRAME_SECONDS]));
}

module.exports = { cameraRequested, cameraViewerKey, requestCameraFrame, publishCameraFrame,
  readUploadedFrame, InvalidCameraFrame, MAX_CAMERA_BODY_BYTES };
