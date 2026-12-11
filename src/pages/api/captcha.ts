import type { APIRoute } from 'astro';
import {
  CAPTCHA_COOKIE_NAME,
  captchaCookieOptions,
  createCaptchaChallenge,
} from '../../lib/captcha';

export const GET: APIRoute = async ({ cookies }) => {
  const challenge = createCaptchaChallenge();
  cookies.set(CAPTCHA_COOKIE_NAME, challenge.token, captchaCookieOptions);

  return new Response(
    JSON.stringify({
      token: challenge.token,
      image: challenge.imageDataUri,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  );
};
