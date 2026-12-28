import { Int, ObjectType } from '@nestjs/graphql';

import { Restricted } from '../../common/decorators/restricted.decorator.js';
import { UnifiedField } from '../../common/decorators/unified-field.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';

/**
 * Dimensions of an image, so a page can reserve its space before the image is loaded.
 *
 * For an output field of a project, filled with `fileService.getImageSizeInTime(id, serviceOptions)`:
 * `@UnifiedField({ isOptional: true, type: () => CoreImageSize }) logoSize?: CoreImageSize`
 */
@ObjectType({ description: 'Dimensions of an image' })
@Restricted(RoleEnum.S_EVERYONE)
export class CoreImageSize {
  @UnifiedField({
    description: 'Height in pixels',
    gqlType: Int,
    roles: RoleEnum.S_EVERYONE,
    type: () => Number,
  })
  height: number = undefined;

  @UnifiedField({
    description: 'Width in pixels',
    gqlType: Int,
    roles: RoleEnum.S_EVERYONE,
    type: () => Number,
  })
  width: number = undefined;
}
