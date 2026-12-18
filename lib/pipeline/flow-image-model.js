export const FLOW_IMAGE_MODEL = "BELUGA";
export const FLOW_IMAGE_CREDIT_COST = 0;

export function assertFlowImageModel(value) {
  const requested = typeof value === "string" && value.trim() ? value.trim() : FLOW_IMAGE_MODEL;
  if (requested !== FLOW_IMAGE_MODEL) {
    throw new Error(`Google Flow image generation requires ${FLOW_IMAGE_MODEL}`);
  }
  return FLOW_IMAGE_MODEL;
}
