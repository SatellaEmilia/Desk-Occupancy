"""Build a browser preview from a captured frame and anonymous detections."""

import logging


LOGGER = logging.getLogger(__name__)
PREVIEW_WIDTH = 960
PREVIEW_HEIGHT = 540
LETTERBOX_COLOR = (29, 35, 27)
PERSON_COLOR = (0, 220, 255)
OCCUPIED_ZONE_COLOR = (90, 215, 115)
EMPTY_ZONE_COLOR = (245, 170, 95)
OUTLINE_COLOR = (24, 24, 24)


def publish_preview(monitor, cv2, frame, desks, occupied, person_boxes):
    if not monitor.wants_camera_preview():
        return

    try:
        height, width = frame.shape[:2]
        scale = min(PREVIEW_WIDTH / width, PREVIEW_HEIGHT / height)
        fitted = max(1, round(width * scale)), max(1, round(height * scale))
        if fitted != (width, height):
            interpolation = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
            width, height = fitted
            image = cv2.resize(frame, fitted, interpolation=interpolation)
        else:
            image = frame.copy()

        def pixel(x, y):
            return round(x * (width - 1)), round(y * (height - 1))

        for desk in desks:
            left, top, right, bottom = desk["zone"]
            start, end = pixel(left, top), pixel(right, bottom)
            color = OCCUPIED_ZONE_COLOR if desk["id"] in occupied else EMPTY_ZONE_COLOR
            cv2.rectangle(image, start, end, OUTLINE_COLOR, 4, cv2.LINE_AA)
            cv2.rectangle(image, start, end, color, 2, cv2.LINE_AA)
            origin = (start[0] + 4, max(16, start[1] - 5))
            cv2.putText(image, desk["label"], origin, cv2.FONT_HERSHEY_SIMPLEX, 0.5, OUTLINE_COLOR, 3, cv2.LINE_AA)
            cv2.putText(image, desk["label"], origin, cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 1, cv2.LINE_AA)

        for left, top, right, bottom in person_boxes:
            start, end = pixel(left, top), pixel(right, bottom)
            center = pixel((left + right) / 2, (top + bottom) / 2)
            cv2.rectangle(image, start, end, OUTLINE_COLOR, 3, cv2.LINE_AA)
            cv2.rectangle(image, start, end, PERSON_COLOR, 1, cv2.LINE_AA)
            cv2.circle(image, center, 5, OUTLINE_COLOR, -1, cv2.LINE_AA)
            cv2.circle(image, center, 3, PERSON_COLOR, -1, cv2.LINE_AA)

        horizontal = PREVIEW_WIDTH - width
        vertical = PREVIEW_HEIGHT - height
        if horizontal or vertical:
            image = cv2.copyMakeBorder(
                image, vertical // 2, vertical - vertical // 2,
                horizontal // 2, horizontal - horizontal // 2,
                cv2.BORDER_CONSTANT, value=LETTERBOX_COLOR,
            )
        encoded, jpeg = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 75])
    except cv2.error:
        LOGGER.debug("Could not render the browser camera preview")
        return

    if encoded:
        monitor.publish_camera_preview(jpeg.tobytes())
    else:
        LOGGER.debug("Could not encode the browser camera preview")
