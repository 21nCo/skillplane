import { buildVersionResponse } from "@skillplane/config";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ platform }) =>
  buildVersionResponse(platform?.env);
