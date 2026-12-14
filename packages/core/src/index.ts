export const WORKSPACE_NAME = "snap";

export {
  clampRectToBounds,
  normalizeRect,
  nudgeRect,
  placeDimensionPill,
  placeFloatingHud,
  placeLoupe,
  resizeRectByHandle,
  toPhysicalRect,
  type HudPlacementResult,
  type Point,
  type Rect,
  type ResizeHandle,
  type Size,
} from "./geometry";

export {
  INITIAL_CAPTURE_SESSION,
  transitionCaptureSession,
  type CaptureMode,
  type CapturePhase,
  type CaptureSessionEvent,
  type CaptureSessionState,
} from "./session";

export {
  ANNOTATION_INKS,
  FRAME_PRESETS,
  addAnnotationNode,
  createSnapDocument,
  getInkSpec,
  nextStepNumber,
  removeAnnotationNode,
  setDocumentBackdrop,
  setDocumentCrop,
  updateAnnotationNode,
  type AnnotationNode,
  type ArrowAnnotationNode,
  type BackdropSpec,
  type BaseNode,
  type EllipseAnnotationNode,
  type FramePresetId,
  type FreehandAnnotationNode,
  type InkSpec,
  type InkTokenId,
  type LineAnnotationNode,
  type RectAnnotationNode,
  type RedactAnnotationNode,
  type SnapDocument,
  type SnapDocumentSource,
  type SpotlightAnnotationNode,
  type StepCounterAnnotationNode,
  type TextAnnotationNode,
} from "./scene";

export {
  canRedo,
  canUndo,
  createDocumentHistory,
  pushDocumentState,
  redoDocument,
  resetDocumentHistory,
  undoDocument,
  type DocumentHistory,
  type PushDocumentStateOptions,
} from "./history";

export {
  detectSensitiveInText,
  findSensitiveRectsInOcrLines,
  type OcrLineInput,
  type SensitiveCandidateRect,
  type SensitiveCategory,
  type SensitiveMatch,
} from "./privacy";
