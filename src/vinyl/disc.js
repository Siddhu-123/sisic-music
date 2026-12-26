// Sizes shared by the groove pictures, the drawing and the arm. Radii are shares of the record (1 = the rim).
export const CUT_RATE = 11025;
export const TURN_SAMPLES = CUT_RATE * (60 / 45); // 14,700 exactly
export const PLACES = 64;                         // places a groove picture has for one turn
export const DISC = { outer: 0.93, inner: 0.475, label: 0.4 };
