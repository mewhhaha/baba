/** A required frontend buffer exceeds a device limit. */
export class GpuFrontendCapacityError extends Error {
  /** Affected allocation. */
  readonly bufferName: string;
  /** Required bytes. */
  readonly required: number;
  /** Device limit in bytes. */
  readonly available: number;

  /** Identify the buffer and byte budget. */
  constructor(bufferName: string, required: number, available: number) {
    super(
      `GPU frontend ${bufferName} buffer needs ${required} bytes, but the device limit is ${available}.`,
    );
    this.name = "GpuFrontendCapacityError";
    this.bufferName = bufferName;
    this.required = required;
    this.available = available;
  }
}
