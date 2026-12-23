/**
 * The exact vCard text a contact record was parsed from. Another app's card does not
 * serialize back to its own text, so only this text can prove that a contact is unchanged on
 * the server. A symbol key follows the record through object spreads but never reaches JSON,
 * the display cache or a serialized card. A draft must drop it: its fields no longer match.
 */
export const contactSource: unique symbol = Symbol('contactSource')
