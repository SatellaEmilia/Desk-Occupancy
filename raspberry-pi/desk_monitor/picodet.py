"""Person detection with PaddleDetection's PicoDet-M 416 COCO export."""

from __future__ import annotations


INPUT_SIZE = 416
STRIDES = (8, 16, 32, 64)
OUTPUT_NAMES = tuple(f"transpose_{index}.tmp_0" for index in range(2 * len(STRIDES)))


class PicoDet:
    def __init__(self, cv2, model_path):
        import numpy as np

        self._cv2 = cv2
        self._np = np
        self._net = cv2.dnn.readNetFromONNX(str(model_path))
        if set(self._net.getUnconnectedOutLayersNames()) != set(OUTPUT_NAMES):
            raise RuntimeError("Expected the PaddleDetection PicoDet 416 COCO ONNX export.")
        self._mean = np.float32([0.485, 0.456, 0.406]).reshape(1, 3, 1, 1)
        self._std = np.float32([0.229, 0.224, 0.225]).reshape(1, 3, 1, 1)
        self._bins = np.arange(8, dtype=np.float32)

    def detect(self, frame, minimum):
        cv2, np = self._cv2, self._np
        image = cv2.resize(frame, (INPUT_SIZE, INPUT_SIZE), interpolation=cv2.INTER_CUBIC)
        blob = cv2.dnn.blobFromImage(image, 1 / 255, swapRB=True)
        self._net.setInput((blob - self._mean) / self._std)
        outputs = self._net.forward(OUTPUT_NAMES)

        boxes, scores = [], []
        for level, stride in enumerate(STRIDES):
            side = (INPUT_SIZE + stride - 1) // stride
            shape = (1, side * side)
            classes, distances = outputs[2 * level:2 * level + 2]
            if classes.shape != (*shape, 80) or distances.shape != (*shape, 32):
                raise RuntimeError("Expected the PicoDet 416 model with COCO class scores and box distributions.")

            classes = classes[0]
            # COCO index 0 is person. Use only predictions whose top class is person.
            indices = np.flatnonzero((classes[:, 0] >= minimum) & (classes.argmax(axis=1) == 0))
            if not len(indices):
                continue
            logits = distances[0, indices].reshape(-1, 4, len(self._bins))
            weights = np.exp(logits - logits.max(axis=2, keepdims=True))
            offsets = (weights @ self._bins) / weights.sum(axis=2) * stride
            rows, cols = np.divmod(indices, side)
            x, y = (cols + 0.5) * stride, (rows + 0.5) * stride
            # The four predicted distances are left, top, right, and bottom from the anchor.
            corners = np.column_stack((x - offsets[:, 0], y - offsets[:, 1], x + offsets[:, 2], y + offsets[:, 3]))
            corners = (corners / INPUT_SIZE).clip(0, 1)
            for box, score in zip(corners, classes[indices, 0]):
                if box[0] < box[2] and box[1] < box[3]:
                    boxes.append(tuple(map(float, box)))
                    scores.append(float(score))

        rectangles = [(left, top, right - left, bottom - top) for left, top, right, bottom in boxes]
        keep = cv2.dnn.NMSBoxes(rectangles, scores, 0.0, 0.5)
        return [(boxes[index], scores[index]) for index in np.asarray(keep).ravel()]
