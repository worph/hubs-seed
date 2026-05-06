export const optEnv = (k, fallback = "") => {
  const v = process.env[k];
  return v === undefined || v === "" ? fallback : v;
};

export const requireEnv = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env var: ${k}`);
  return v;
};
