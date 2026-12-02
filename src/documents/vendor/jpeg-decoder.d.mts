export default function decode(bytes: Uint8Array, options: {
  useTArray: true;
  formatAsRGBA: false;
  tolerantDecoding: false;
  maxResolutionInMP: number;
  maxMemoryUsageInMB: number;
}): { data: Uint8Array; width: number; height: number };
