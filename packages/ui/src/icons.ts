// The `@skillplane/ui/icons` entry. IconFn generates everything in ./icons/, and its index leaves the component out.
//
// `iconfn check` reads icon names from `<Icon>` only when it is imported from `@skillplane/ui/icons/Icon.svelte`, so
// use that import on screens. With `Icon` from here, only the typecheck catches an icon that is not in the config.
// The `importPath` in iconfn.config.json ends in a slash so that the check accepts both imports.
export { default as Icon } from "./icons/Icon.svelte";
export { iconSizes, spriteUrl, type IconName } from "./icons/index.js";
