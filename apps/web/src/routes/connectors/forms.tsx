// The add forms, one per service (the ad networks': ads-forms.tsx). Each checks first (POST .../connectors/check,
// which saves nothing), then connects (POST .../connectors). The API checks
// again live before it saves. Keys stay in this screen's state only.

export { BingForm } from "./forms/BingForm.tsx";
export type { FormProps } from "./forms/form-parts.tsx";
export { add, check, Footer, message, NameInput, useNameField } from "./forms/form-parts.tsx";
export { GitHubForm } from "./forms/GitHubForm.tsx";
export { GoogleForm } from "./forms/GoogleForm.tsx";
export { UmamiForm } from "./forms/UmamiForm.tsx";
