"""Detect faces and match them to an opt-in local photo gallery."""

from math import isfinite
from pathlib import Path


DEFAULT_FACE_DETECTOR = "models/face_detection_yunet_2023mar.onnx"
DEFAULT_FACE_RECOGNIZER = "models/face_recognition_sface_2021dec.onnx"
FACE_IMAGE_TYPES = {".jpg", ".jpeg", ".png"}
MIN_FACE_PIXELS = 40
MATCH_THRESHOLD = 0.50
MATCH_MARGIN = 0.08


class FaceAnalyzer:
    def __init__(self, cv2, detector_path, recognizer_path=None, gallery_path=None):
        if (recognizer_path is None) != (gallery_path is None):
            raise ValueError("Face recognition needs both an SFace model and an enrollment gallery.")

        self._cv2 = cv2
        self._recognizer = None
        self._gallery = {}
        self._input_size = (320, 320)
        detector_path = self._model_path(detector_path)
        try:
            self._detector = cv2.FaceDetectorYN.create(detector_path, "", self._input_size)
        except (AttributeError, cv2.error) as error:
            raise RuntimeError(f"Could not load the YuNet face detector from {detector_path}: {error}") from error

        if recognizer_path is not None:
            recognizer_path = self._model_path(recognizer_path)
            try:
                self._recognizer = cv2.FaceRecognizerSF.create(recognizer_path, "")
            except (AttributeError, cv2.error) as error:
                raise RuntimeError(f"Could not load the SFace face recognizer from {recognizer_path}: {error}") from error
            self._gallery = self._load_gallery(Path(gallery_path))

    @staticmethod
    def _model_path(path):
        if not Path(path).is_file():
            raise RuntimeError(f"Missing face model file {path}. See the tracking setup in README.md.")
        return str(path)

    @property
    def recognition_enabled(self):
        return self._recognizer is not None

    def detect(self, frame):
        """Return YuNet boxes and landmarks in the input frame's pixel coordinates."""
        height, width = frame.shape[:2]
        try:
            if (width, height) != self._input_size:
                self._detector.setInputSize((width, height))
                self._input_size = (width, height)
            _, faces = self._detector.detect(frame)
        except self._cv2.error as error:
            raise RuntimeError(f"YuNet face detection failed. Check the OpenCV and model versions: {error}") from error
        return faces if faces is not None else ()

    def _load_gallery(self, gallery):
        import numpy as np

        if not gallery.is_dir():
            raise ValueError(f"Face gallery folder does not exist: {gallery}")

        enrolled = {}
        for folder in sorted(gallery.iterdir()):
            if not folder.is_dir():
                continue
            photos = [
                path for path in sorted(folder.iterdir())
                if path.is_file() and path.suffix.lower() in FACE_IMAGE_TYPES
            ]
            if not photos:
                raise ValueError(f"Add at least one JPG or PNG enrollment photo to {folder}.")

            features = []
            for photo in photos:
                encoded = np.frombuffer(photo.read_bytes(), dtype=np.uint8)
                try:
                    image = self._cv2.imdecode(encoded, self._cv2.IMREAD_COLOR) if encoded.size else None
                except self._cv2.error as error:
                    raise ValueError(f"Could not read enrollment photo {photo}.") from error
                if image is None:
                    raise ValueError(f"Could not read enrollment photo {photo}.")
                faces = self.detect(image)
                if len(faces) != 1 or min(faces[0][2:4]) < MIN_FACE_PIXELS:
                    raise ValueError(
                        f"Enrollment photo {photo} needs exactly one clear face at least "
                        f"{MIN_FACE_PIXELS} pixels wide and tall."
                    )
                features.append(self._feature(image, faces[0]))
            enrolled[folder.name] = features

        if not enrolled:
            raise ValueError(f"Add a named subfolder for each enrolled person in {gallery}.")
        return enrolled

    def _feature(self, frame, face):
        try:
            aligned = self._recognizer.alignCrop(frame, face)
            return self._recognizer.feature(aligned).copy()
        except self._cv2.error as error:
            raise RuntimeError(f"SFace could not process a detected face: {error}") from error

    def identify(self, frame, face):
        """Return an enrolled name only for a clear, distinct match."""
        if not self._gallery or min(face[2:4]) < MIN_FACE_PIXELS:
            return None

        feature = self._feature(frame, face)
        metric = self._cv2.FaceRecognizerSF_FR_COSINE
        scores = []
        for name, references in self._gallery.items():
            similarities = [self._recognizer.match(feature, reference, metric) for reference in references]
            valid = [similarity for similarity in similarities if isfinite(similarity)]
            if valid:
                scores.append((max(valid), name))
        if not scores:
            return None

        scores.sort(reverse=True)
        best_score, name = scores[0]
        if best_score < MATCH_THRESHOLD or (len(scores) > 1 and best_score - scores[1][0] < MATCH_MARGIN):
            return None
        return name
