import { api, type AppBindings } from "./api";

const worker: ExportedHandler<AppBindings> = api;
export default worker;
