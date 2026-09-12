// GET /api/altcha/challenge —— 下发 ALTCHA 人机验证挑战
import { json } from '../_lib.js';
import { createChallenge } from '../_altcha.js';

export async function onRequestGet({ env }) {
  const ch = await createChallenge(env, 50000, 5 * 60 * 1000);
  return json(200, ch);
}

export async function onRequestOptions() {
  return json(204, {});
}
