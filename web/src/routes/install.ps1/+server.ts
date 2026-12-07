import { installer } from '#lib/server/installer.ts';
import type { RequestHandler } from './$types';

export const prerender = false;
export const GET: RequestHandler = ({ url }) => installer('ps1', url);
