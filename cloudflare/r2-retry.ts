export async function retryR2<T>(attempt: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < 3; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
      if (i < 2) await new Promise((resolve) => setTimeout(resolve, 15 * (i + 1)));
    }
  }
  throw lastError;
}
