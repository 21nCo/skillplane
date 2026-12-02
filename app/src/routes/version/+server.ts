import { runtimeBindings } from "$lib/server/api.js";
import { buildVersionResponse } from "@skillplane/config";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ platform }) =>
  buildVersionResponse(runtimeBindings(platform));
