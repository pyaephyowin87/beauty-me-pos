// Production shim types for the actionFields macro.
export type FieldProps = {
  name: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  step?: number | "any";
  type?: "email" | "url" | "number";
};

export type RequestFields<S> = S extends { shape: infer Shape }
  ? { readonly [F in keyof Shape]: RequestFields<Shape[F]> }
  : S extends { element: infer Item }
    ? RequestFields<Item>
    : S extends { unwrap(): infer Inner }
      ? RequestFields<Inner>
      : FieldProps;

type ActionRequestFields<A> = A extends { request: { shape: infer Shape } }
  ? { readonly [F in keyof Shape]: RequestFields<Shape[F]> }
  : Record<never, never>;

export type ActionFields<A> = { readonly [K in keyof A]: ActionRequestFields<A[K]> };

export declare function actionFields<A>(): ActionFields<A>;
