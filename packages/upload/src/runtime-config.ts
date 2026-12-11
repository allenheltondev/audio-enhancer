export function positiveSafeIntegerSetting(environment: Record<string, string | undefined>, name: string): number {
  const value = Number(environment[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid positive integer configuration: ${name}`);
  return value;
}
