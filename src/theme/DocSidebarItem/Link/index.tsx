import React, {type ReactNode} from 'react';
import clsx from 'clsx';
import OriginalDocSidebarItemLink from '@theme-original/DocSidebarItem/Link';
import type DocSidebarItemLinkType from '@theme/DocSidebarItem/Link';
import type {WrapperProps} from '@docusaurus/types';
import {useLessonProgress} from '@site/src/lib/progress';

type Props = WrapperProps<typeof DocSidebarItemLinkType>;

export default function DocSidebarItemLinkWrapper(props: Props): ReactNode {
  const {isCompleted} = useLessonProgress();
  const done = isCompleted(props.item.href);

  const item = done
    ? {
        ...props.item,
        className: clsx(props.item.className, 'apollo-sidebar-done'),
      }
    : props.item;

  return <OriginalDocSidebarItemLink {...props} item={item} />;
}
